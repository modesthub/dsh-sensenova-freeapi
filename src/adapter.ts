/**
 * SenseNova（OpenAI 兼容）provider 适配器（host 侧）。
 *
 * 复用参考插件 @mars-sea/dsh-commandcode-provider 的适配器结构，但只保留
 * OpenAI 兼容的目录拉取与 SSE 流式翻译，外加「流开始前的 401 账号轮换」
 * （429 不轮换：一个会话固定一个 key，保护服务端按 key 命中的 prompt 缓存，
 * 429 交由宿主重试层退避后原 key 重试）。
 * 与 pi-ai 的 `toStreamChunks` 不同，这里直接消费 OpenAI SSE（`data:` 行、
 * `[DONE]`、`choices[].delta`、`finish_reason`、`usage`），不引入第三方流库。
 *
 * 适配器刻意不依赖 cordis/schemastery：每请求的连接事实与 key 解析/轮换
 * 全部通过构造注入，node 测试可直接驱动。
 *
 * @module dsh-sensenova-freeapi/adapter
 */
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  attributionHeaders,
  errorChain,
  offloadedImageText,
  resolveRetryPolicy,
} from '@deepseek-ai/dsh-llm';
import { ToolCallId } from './brand.ts';
import type { ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment';
import type {
  BuiltinLlmFailureCode,
  ContentBlock,
  FinishReason,
  GenerateOptions,
  LlmModelInfo,
  LlmModelReasoningInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ModelModality,
  RequestMessage,
  ResolvedRetryPolicy,
  RetryPolicyConfig,
  StreamChunk,
  TokenUsage,
  ToolCallBlock,
} from '@deepseek-ai/dsh-llm';
import { parseRetryAfterMs } from './accounts.ts';
import {
  DEFAULT_QUEUE_TIMEOUT_MS,
  KeyedConcurrencyGate,
  normalizeConcurrencyLimit,
  type Release,
} from './concurrency.ts';
import {
  extractErrorCode,
  fingerprint,
  summarize,
  type SenseNovaErrorLog,
  type SenseNovaRateLimitEvent,
} from './error-log.ts';
import { groupGateKey, type GroupGapController, type GroupSchedulingConfig, type SensenovaGroupPool } from './group-pool.ts';

/**
 * SenseNova 目录通常不披露上下文字段，这里用 131072 作为合理默认
 * （DeepSeek 系列与 SenseNova 常见模型窗口）；目录有字段时优先采用。
 */
const DEFAULT_CONTEXT_WINDOW = 131_072;
const MODELS_TIMEOUT_MS = 10_000;
/**
 * 非配额 429 的 Retry-After 采信上限（毫秒）：网关头部值超过它就不采信，
 * 回落到本地退避。**不再兼任重试策略的退避上限**——那个已拆到
 * `RETRY_POLICY_MAX_DELAY_MS`（见下，2026-09-17 拆开以消除悬崖）。
 * fix-sensenova-429-quota-retry（2026-09-04 实测）：原 3000ms 与配额窗口量级
 * 不符——TPM 为 60 秒窗口，提升到 60000ms（spec 允许区间 60–120s 的下沿）。
 */
const PROVIDER_RETRY_AFTER_CAP_MS = 60_000;
/**
 * 本适配器可能吐出的 `providerRetryAfterMs` 绝对上限（毫秒）：宽松上限，
 * 防止网关异常 Retry-After 把退避拖到分钟级以外；不影响 TPM 分级档（3–15s）与
 * code 8 固定档（15s）的正常取值。
 *
 * ⚠️ **这个值同时是"悬崖"不变量的一半**：`RETRY_POLICY_MAX_DELAY_MS` 必须 ≥ 它，
 * 否则宿主会对落入 (maxDelayMs, ceiling] 区间的 `pra` 直接放弃重试。
 * `tests/adapter.test.ts` 有一条断言守住这个不变量。
 */
export const QUOTA_RETRY_AFTER_CEILING_MS = 300_000;
/**
 * 提交给宿主重试策略的退避单次上限（毫秒），即 `ResolvedRetryPolicy.backoff.maxDelayMs`。
 *
 * fix-sensenova-429-cliff（2026-09-17 实测）：必须 **≥** 本文件能吐出的
 * `providerRetryAfterMs` 上限。宿主 llm-retry 的判断是
 * `if (pra > policy.maxDelayMs) { if (mode === 'normal') return next() }`
 * —— 超过就**彻底放弃重试**（不是夹到上限），回合立即 error。
 *
 * 原取值沿用 `PROVIDER_RETRY_AFTER_CAP_MS`（60_000），而上游封顶是
 * `QUOTA_RETRY_AFTER_CEILING_MS`（300_000）→ 60~300s 成为"死亡区"：
 * 0917 会话里 `pra > 60000` 恰好出现 2 次（turn 25 = 149344、turn 27 = 61696），
 * **2/2 都未被重试，正是当天唯二回合失败**。
 *
 * 现在两者取同一上限 ⇒ `pra > maxDelayMs` **结构性恒为假**，悬崖无法被构造。
 * 副作用：`maxDelayMs` 同时是 `localDelay()`（无 pra 时的本地指数退避）的封顶，
 * 因此 TIMEOUT 这类无指导的失败，本地退避也会放宽到 300s 上限；仅在连续
 * 多次重试后才会接近该值（500ms 起、×2），可接受。
 */
const RETRY_POLICY_MAX_DELAY_MS = QUOTA_RETRY_AFTER_CEILING_MS;

/**
 * 缺省重试次数预算。
 *
 * 2026-11-01 下调 24 → 6 → 现在 20（方案文档 §1.8）。
 *
 * 原值 24 是「插件内每次重试都换一把 key」时代的产物，实际上游调用是
 * `24 × 内部轮换数`（实测 attempt p50 = 24、max = 81）。当日日志显示：30 次
 * 「多点尝试才成功」的样本里，**29 次的前置耗时 ≥ 10 秒**（p50 = 1286s）——
 * 起作用的是等待，不是换 key。那 23 次多余尝试的唯一效果，是给网关的
 * 「连续 5 次 429 即熔断」计数 +1，主动喂出 424。
 *
 * 为什么最终是 20：配合 `QUOTA_EXHAUSTED_RETRY_FLOOR_MS = 15s`，总等待窗口
 * = 20 × 15s ≈ 300s，**与原方案「一次等 300s」的总时长完全相同**，但中间
 * 多出 20 次命中机会。16:00 的同环境对照证明：稳定版 15s × 4 次就成功了。
 *
 * 关键：次数与单次退避要一起看。把退避从 300s 砍到 15s 而不补次数，总窗口会
 * 从 30 分钟塌缩到 90 秒；只补次数不砍退避，则会变成 6 小时的长睡。两者必须
 * 按「总窗口守恒」成对调整。
 */
export const DEFAULT_RETRY_MAX_RETRIES = 20;
/** 缺省本地退避起点（毫秒）＝官方的 `DEFAULT_INITIAL_DELAY_MS`。 */
export const DEFAULT_RETRY_INITIAL_DELAY_MS = 500;
/** 缺省抖动比例＝官方的 `DEFAULT_JITTER_RATIO`。 */
export const DEFAULT_RETRY_JITTER_RATIO = 0.1;

/**
 * 缺省重试策略配置：`llm-sensenova.retryPolicy` 未配置时的回落值。
 * `index.ts` 的 `RetryPolicyFieldsSchema` 用上面三个标量常量做字段级缺省，
 * 避免两处硬编码漂移。
 *
 * 数值沿革（均为实测驱动，勿凭直觉调小）：
 * - `maxRetries: 24`（2026-09-16）：原 10 次 × 短退避累计窗口仅约 33 秒，对分钟级
 *   TPM 窗口严重不足，直接导致 **13/16 个回合作废**（`turn/end` reason=error）、
 *   8/10 个 subagent 被 429 杀死。429 的代价是"整个回合作废"，比多等几分钟昂贵
 *   得多。若仍不足，应走"429 熔断降级到备用模型"而不是继续加次数。
 * - `backoff.maxDelayMs: 300_000`（2026-09-17）：与 `QUOTA_RETRY_AFTER_CEILING_MS`
 *   对齐以**结构性消除悬崖**（宿主对 `pra > maxDelayMs` 是直接放弃重试，不是夹到
 *   上限），详见 `RETRY_POLICY_MAX_DELAY_MS` 的说明。
 */
export const DEFAULT_RETRY_POLICY_CONFIG: RetryPolicyConfig = {
  mode: 'normal',
  maxRetries: DEFAULT_RETRY_MAX_RETRIES,
  backoff: { maxDelayMs: RETRY_POLICY_MAX_DELAY_MS },
};

/**
 * `DEFAULT_RETRY_POLICY_CONFIG` 的解析结果（模块级缓存）。
 * `resolveRetryPolicy()` 每次调用都新建 frozen 对象，而 `providerRetryPolicy()`
 * 既可能被宿主在注册时调用、也可能被测试反复调用，缓存一份即可。
 */
const FALLBACK_RETRY_POLICY: ResolvedRetryPolicy = resolveRetryPolicy(
  DEFAULT_RETRY_POLICY_CONFIG,
  'llm-sensenova.retryPolicy',
);

/** 配额类 429（code 8，rps/rpm exhausted）退避下限（毫秒）。2026-09-04 实测：速率桶补充 ≈1 个/14s，15s 覆盖一个完整补充周期。 */
export const QUOTA_RATE_RETRY_FLOOR_MS = 15_000;
/**
 * `insufficient_quota` 的退避下限（毫秒）。
 *
 * 2026-11-01 从 300_000 下调到 15_000（方案文档 §1.8）。
 *
 * 原判据（2026-10-31）：认为该 code 是「真额度耗尽」，恢复以分钟计，故取 300s。
 * 但两份证据推翻了它：
 *
 *   1. **用户侧确认配额花不完**——5 小时窗口与周额度在控制台看着都用不掉，
 *      这不是配额问题。该 code 的 message 本身就是 `inference exceeds tpm/rpm
 *      limit`，和 `code 8` 一字不差，只是 code 不同。
 *
 *   2. **同环境 A/B 对照（16:00 实测）**：稳定版插件把同一条 message（code 8）
 *      判成 15s，连续 4 次重试后于 16:07:12 成功；本插件判成 300s，同样 5 分钟
 *      内只发出 1 次请求。**一个试 20 次，一个试 1 次。**
 *
 * 结论：`insufficient_quota` 与 `code 8` 是同一件事的两种 code，退避必须同级。
 * 300s 的真正后果不是「等够了」，而是「重试次数被砍到 1/20」——在恢复时刻
 * 随机的系统里，这等于把命中概率砍到 1/20。
 */
export const QUOTA_EXHAUSTED_RETRY_FLOOR_MS = 15_000;
/**
 * bili 网关「终端态限流」（424 bili_throttle_terminal）的退避下限（毫秒）。
 *
 * 🔴 2026-10-31（v0.5 P0）新增，对应真实报错：
 * `424 {"error":{"type":"rate_limit_error","code":"bili_throttle_terminal","stage":"forward",
 * "message":"upstream rate-limited 6 consecutive request(s) to token.sensenova.cn; bili stops
 * amplifying after 5 consecutive rate limits — resend manually once the provider recovers
 * (a background probe keeps checking at most every 30s) (#4204)","retryable":false}`
 *
 * 语义：上游（商汤账户池）连续 6 次限流 → bili 在连续 5 次后**停止转发放大**并进入终端态，
 * 自身后台探针**至多每 30s** 检测一次上游恢复。撞上它时换 key / 换账户都没用（bili 侧已
 * 熔断），唯一正确的动作是**按探针周期等一轮再重试** ⇒ providerRetryAfterMs ≈ 30s（+抖动），
 * 对齐探针检查间隔，避免宿主无头苍蝇式秒级重试刷出更多 bili 终端态。
 */
const BILI_TERMINAL_RETRY_FLOOR_MS = 30_000;
/** 生成请求连接/首字节超时（毫秒）。2026-09-04 实测：传输挂起 ≈1/5 且无 RST，45s 覆盖大 prompt 建连+首包（design D4/D6）。 */
export const CONNECT_TIMEOUT_MS = 45_000;
/** SSE 流空闲看门狗（毫秒）：距上一事件 ≥ 该值无任何 chunk/事件即按停摆结束。2026-09-04 实测：思考期渠道有空事件/心跳自然重置计时（design D4/D6）。 */
export const STREAM_IDLE_TIMEOUT_MS = 60_000;
/** 已知不可路由的模型 id 清单（已下线路由，调用返回 404/403）。 */
export const KNOWN_UNROUTABLE_MODELS: ReadonlySet<string> = new Set([
  'sensenova-6.7-flash-lite',
  // ⚠️ 2026-09-23 Phase 0 实测：目录里与 `deepseek-flash` 并列存在，是**诱饵 id**。
  // 实测返回 403 / `code: 7` / "model is not available in the current token plan"。
  // v4.1 唯一可调的 id 是 `deepseek-flash`。不过滤掉它 ⇒ 用户在选择器里选到就必然失败。
  'deepseek-v4.1-flash',
]);
/** 明确的模型不可用错误码（不在默认可重试集合内，故不触发 provider 重试）。 */
const MODEL_NOT_FOUND_CODE = 'MODEL_NOT_FOUND';

/**
 * 把本插件的自有失败码交给 `LlmError`。
 *
 * DSH 0.3.0 起 `LlmError` 的第二个参数在类型上收紧为 `BuiltinLlmFailureCode`
 * （内置码联合 |= `HTTP_${number}`），但运行时只是原样保存字符串。本插件用
 * `PROVIDER_PROTOCOL_ERROR` / `PROVIDER_HTTP_ERROR` / `MODEL_NOT_FOUND` 三个自有码
 * 做错误日志分类与重试分流（见 `error-log.ts`），映射到内置码会静默改变重试行为，
 * 因此只在类型层断言，不改变实际码值。
 * @param code - 本插件定义的失败码。
 * @returns 同一个字符串，仅满足 `LlmError` 的静态签名。
 */
const failureCode = (code: string): BuiltinLlmFailureCode => code as BuiltinLlmFailureCode;
/**
 * 模型 id → 标准显示名的显式品牌映射。
 *
 * 🔴 2026-09-23 补齐：此前只有 6.7-flash-lite 一条，其余模型在选择器里显示裸 id
 * （`deepseek-flash` / `kimi-k3`），用户无法判断「deepseek-flash」其实是 V4.1。
 */
const DISPLAY_NAME_OVERRIDES: ReadonlyMap<string, string> = new Map([
  ['sensenova-6.7-flash-lite', 'Sensenova 6.7 Flash Lite'],
  ['sensenova-6.8-flash-lite', 'SenseNova 6.8 Flash Lite'],
  // 2026-11-03 新增（sensenova-docs/DIFF-vs-20261021.md）：新一代多模态智能体模型，
  // 文档名称为「SenseNova 6.8 Flash」（注意与大写 Sense vs 小写的 eve 无关，按文档）。
  ['sensenova-6.8-flash', 'SenseNova 6.8 Flash'],
  ['deepseek-v4-flash', 'DeepSeek V4 Flash'],
  ['deepseek-flash', 'DeepSeek V4.1 Flash'],
  ['deepseek-v4-pro', 'DeepSeek V4 Pro'],
  // 2026-11-12（DIFF-vs-20261103.md）：GLM-5.2 换代 GLM-5.3。旧的 5.2 条目保留 ——
  // 用户明确「下线的就不理了，照常登记，后续版本迭代时再删」，避免历史配置报错。
  ['glm-5.3', 'GLM-5.3'],
  ['glm-5.2', 'GLM-5.2'],
  ['kimi-k3', 'Kimi K3'],
]);

/**
 * 模型族推理档位（**值为 API wire 原值，直接透传**）。
 *
 * 🔴 **2026-09-23 Phase 0 按服务端实测重新标定（131 用例）—— 以 400 报错原文为准，不照文档**：
 *
 * | 模型 | 服务端权威词表 | 文档口径 | 差异 |
 * |---|---|---|---|
 * | `sensenova-6.8-flash-lite` | `low medium high xhigh none` | `low medium max high` + none | **文档的 `max` 是错的（实测 400）**；`xhigh` 文档没提但可用 |
 * | `deepseek-v4-flash` | `low medium high xhigh none` | `low medium high max` + none | 同上 |
 * | `deepseek-flash`(v4.1) | 全 7 档均通过 | `none low high max` | **2026-10-25 按文档收敛为原生 4 档**（见下） |
 * | `glm-5.2` | 全 7 档均通过 | 全 7 档 | ✅ 一致 |
 * | `kimi-k3` | 全 7 档均通过 | `low medium high max` | 文档漏了 `minimal`/`xhigh`/`none` |
 *
 * ⚠️ **`max` 绝不能加给 lite / v4**：服务端原文
 * `field ReasoningEffort invalid, should be one of: low, medium, high, xhigh, none`。
 * 照文档加上去 ⇒ 用户一选到它就吃 400。
 *
 * ⚠️ **`deepseek-v4-pro` 未在 Phase 0 复测**（不在本次 5 模型范围），**原值保留不动** ——
 * 不引入未经实测的值。
 *
 * 数组顺序 = UI 展示顺序。`none` 一律排首位，对齐官方 `llm-deepseek` 的
 * `Off / Low / High / Max` 范式（`packages/llm/llm-deepseek/src/model-info.ts:9-40`）。
 *
 * 🔴 **2026-10-25 修订（v4.1 收敛为原生档位）**：用户指出 v4.1 的 7 档"多出很多选项"。
 * 官方文档（`10-model-deepseek-flash.md`）原文：**原生支持 `none`/`low`/`high`/`max`**，
 * 其余为**兼容映射**（`minimal`→`low`，`medium`/`xhigh`→`high`，`ultra`→`max`）。
 * 映射值虽被服务端接受（不 400），但**不产生独立效果** —— 在 UI 里并列展示会让用户
 * 误以为有 7 档强度可调。现收敛为 4 个原生档，与文档一致。
 *
 * ⚠️ `deepseek-v4-flash`（V4）保持 5 档不变：文档写 `max`，但**服务端实测拒绝 `max`**、
 * 只接受 `xhigh`（Phase 0 已锁定，测试 `tests/adapter.test.ts` 有护栏）。
 */
export const KNOWN_EFFORTS: ReadonlyMap<string, readonly string[]> = new Map([
  ['sensenova-6.8-flash-lite', ['none', 'low', 'medium', 'high', 'xhigh']],
  // 6.8-flash：文档六档 minimal/low/medium/high/xhigh/max，思考**强制开启**不可关 ⇒
  // 不提供 none（2026-11-03，DIFF-vs-20261021.md）。未实测的服务端词表，待 Phase 0 复测。
  ['sensenova-6.8-flash', ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']],
  ['deepseek-v4-flash', ['none', 'low', 'medium', 'high', 'xhigh']],
  ['deepseek-flash', ['none', 'low', 'high', 'max']],
  ['deepseek-v4-pro', ['low', 'high', 'max']],
  // GLM-5.3（2026-11-12 新增）：文档原文「思考始终开启，thinking.type 只接受 enabled，
  // 传 disabled 请求会失败」，reasoning_effort **只接受 low / high / max**（默认 max）。
  // ⇒ 不给 none / minimal / medium / xhigh —— 发了会被服务端拒绝或静默无效。
  ['glm-5.3', ['low', 'high', 'max']],
  ['glm-5.2', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']],
  ['kimi-k3', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']],
]);

/** 手动模型可选覆盖（用户设置持久化）。 */
export interface ModelSelection {
  include: readonly string[];
  exclude: readonly string[];
}

export interface SensenovaConnection {
  apiBase: string;
  /** 已配置账户槽位总数，用于轮换上限（tried.size < accountCount）。 */
  accountCount: number;
  /** 每 key 并发生成请求上限（正整数）；非法值在并发闸内回退 1。 */
  concurrency?: number;
  /**
   * 并发闸排队超时（毫秒）；缺省 concurrency.DEFAULT_QUEUE_TIMEOUT_MS。
   * 长程任务下服务 p90 可超过默认 60s，排队超时会让请求直接失败并交宿主重试层
   * （每次重试都重排），是「并发 1 + 慢响应」场景的主要丢回合来源之一。
   */
  queueMs?: number;
  /** 配额类 429 粘性换 key 开关（默认关；开启后仅配额类 429 触发切换，design D5）。 */
  quotaRotation?: boolean;
  /**
   * 2026-10-23（方案2）：撞 429 后插件内原地等待重试的配置。
   *
   * 实测痛点：429 抛给宿主后触发 16~18s 指数退避空转（20 步任务 9 次重试，
   * delayMs p50=16.7s）。本配置让插件先原地等 `waitMs` 再重试同一把 key
   * （最多 `maxRetries` 次），成功则省掉一次宿主退避周期；用尽仍 429 才抛宿主。
   *
   * 默认开启（maxRetries **1**，2026-10-26 下调：3 次×20s=60s 的等待比宿主退避还长）；
   * `waitMs` 按模型取 {@link MODEL_CONNECT_RETRY_WAIT_MS}
   * （2026-10-31 统一下调到 5s），设置里显式配 `waitMs`
   * 或 `modelWaitMs` 可覆盖；`maxRetries: 0` 关闭（行为与原版一致）。
   *
   * 2026-10-25 实测依据：
   *  - 撞 429 后**立即重试**（0ms）成功率 2/5，**等 10s** 重试 3/3 → 2s 属"连击区"；
   *  - deepseek-flash 大请求（24k tokens）TPM 恢复 >15s，15~90s 间隔成功率都约 50%；
   *  - deepseek-v4-flash 配额宽松（单账户连发 4 个大请求全过），10s 足够。
   */
  connectRetry?: {
    maxRetries?: number;
    /** 全局缺省等待（毫秒）；未配 modelWaitMs 时作为兜底。 */
    waitMs?: number;
    /** 按模型 id 覆盖等待（毫秒），优先级高于 waitMs。 */
    modelWaitMs?: Record<string, number>;
  };
  /** 手动模型可选覆盖；缺省等价于空选择（自动过滤）。 */
  modelSelection?: ModelSelection;
  /**
   * 已解析的重试策略（`llm-sensenova.retryPolicy` 配置的产物）。
   *
   * ⚠️ 宿主的**注册表在 registerAdapter 时捕获**这个值，此后每请求不再读
   * ⇒ 改配置必须触发 `registration.replace()` 才会生效（见 `index.ts` 的
   * `ensureRegistrationFacts`）。缺省时 `providerRetryPolicy()` 回落到
   * `DEFAULT_RETRY_POLICY_CONFIG`。
   */
  retryPolicy?: ResolvedRetryPolicy;
  /**
   * L2 连接级请求参数默认值（`llm-sensenova.requestParams`）。
   *
   * ⚠️ **每请求从 `deps.options()` 重读**，因此改了配置即刻生效、无需
   * `registration.replace()`。真正的过滤在 `l2ParamsFor()` ——
   * 这里只承载用户填的值，**能不能发由模型白名单决定**。
   */
  requestParams?: SensenovaRequestParams;
  /**
   * 组粒度调度配置（`llm-sensenova.scheduling`，v0.5 P1）。
   *
   * 未配置时组调度**关闭**：gate 以 apiKey 为键、limit=每 key 并发（与 P0 行为一致）；
   * 配置后按 {@link GroupSchedulingConfig} 归一化（见 `group-pool.ts` 的
   * `resolvedGroupScheduling`），gate 改以 `group:<index>` 为键、limit=组容量（=账户数）。
   */
  scheduling?: GroupSchedulingConfig;
}

const EMPTY_MODEL_SELECTION: ModelSelection = { include: [], exclude: [] };

/** 生成请求三段超时注入（毫秒，测试用）；缺省用模块级常量/并发闸默认。 */
export interface SensenovaTimeouts {
  /** 连接/首字节超时；缺省 CONNECT_TIMEOUT_MS。 */
  connectMs?: number;
  /** SSE 流空闲看门狗；缺省 STREAM_IDLE_TIMEOUT_MS。 */
  streamIdleMs?: number;
  /** 并发闸排队超时；缺省 concurrency.DEFAULT_QUEUE_TIMEOUT_MS。 */
  queueMs?: number;
}

// ── 图片（多模态）支持 ──────────────────────────────────────────────────
/**
 * 官方文档确认支持视觉的模型表。**两种情形都要登记**：
 *
 * 1. **元数据滞后**：`/v1/models` 未标 `image`（如 kimi-k3，实测其
 *    `input_modalities` 只有 `["text"]`，但原生多模态、只吃 Base64 Data-URL）。
 * 2. **目录未加载**（2026-09-20 端到端实测新增）：`resolveModel` 在目录还没拉到时
 *    走 `inputModalitiesFrom({}, model)` 兜底。**兜底若返回 `['text']`，宿主会把
 *    该模型当成纯文本模型**，后果有二 ——
 *    ① `session-controller` 的入站闸门（`commands.ts:338`）直接拒收图片，
 *       报 `session/attachment-invalid / MODEL_DOES_NOT_SUPPORT_IMAGES`，
 *       UI 文案是"当前模型不支持图片，请切换支持图片的模型"；
 *    ② 就算绕过入站，`llm` 服务的 gate 也会把图片投影成文本占位。
 *    ⇒ **刚启动 `dsh web`、模型选择器还没打开过时贴图会被误拒**，
 *    而这与模型的真实能力无关（网关 `input_modalities` 明确含 image）。
 *
 * 登记在此的模型：目录拉到后仍按目录声明走（含 image 时去重不重复加）；
 * 目录未加载时由本表保证能力不退化。
 */
// 2026-11-03：新增 sensenova-6.8-flash —— 文档明确「图像输入（公网 URL / Base64）」，
// 与 6.8-flash-lite 同为多模态（DIFF-vs-20261021.md 新章节）。
// 2026-12-27：新增 sensenova-6.9-flash —— 实时 /v1/models 实测 input_modalities=["text","image"]。
// 不在表里时，目录尚未拉取（冷目录）的 resolveModel 会误判为 text-only ⇒ 宿主拒收贴图
// 或把图片投影成占位文本；登记后与 6.8-flash 一样冷目录也报 image。
export const DOCUMENTED_VISION_MODELS = new Set(['kimi-k3', 'sensenova-6.8-flash-lite', 'sensenova-6.8-flash', 'sensenova-6.9-flash', 'deepseek-flash']);

/**
 * 文档确认**没有**视觉能力的模型（**不得**进入 `DOCUMENTED_VISION_MODELS`）。
 *
 * 2026-09-23 Phase 0 实测，两个「无视觉」模型收图后的行为**完全不同**，必须区分对待：
 *
 * | 模型 | 行为 | 证据 |
 * |---|---|---|
 * | `deepseek-v4-flash` | 🔴 **静默丢弃 + 会幻觉** | 同图两次：一次答「有一个由小点组成的**心形**图案，数字是**"9"**」（完整编造） |
 * | `glm-5.2` | ✅ **诚实拒答** | 两次均明确「我无法直接看到您提到的图片…不具备处理或识别图像的能力」 |
 *
 * 量化铁证：v4-flash 带图 `prompt_tokens = 109` vs **纯文本对照 `14`** ⇒
 * **图片被网关接受并计费了，但模型不使用它** ⇒ 模型按语义自锚定编内容。
 *
 * 本表**不参与能力上报**（不改变 `inputModalities`，那些模型仍是 `['text']`），
 * 仅供设置页「当前模型」面板显示警示文案，避免用户贴图后拿到幻觉答案却毫无报错。
 */
// 2026-11-12：GLM-5.3 文档「使用限制 → 输入模态：仅支持文本」⇒ 与 5.2 同属纯文本。
// 收图行为未经实测，暂按 5.2 的「诚实拒答」登记（比 hallucinates 安全）。
export const DOCUMENTED_TEXT_ONLY_MODELS = new Set(['deepseek-v4-flash', 'glm-5.2', 'glm-5.3']);

/**
 * 模型级输出预算覆盖（token）。
 *
 * 规则：**`min(服务端实测上限, 131072)`**，2026-09-23 Phase 0 用「超限值触发 400
 * 读报错原文」拿到服务端权威区间：
 *
 * | 模型 | 服务端区间（400 原文） | 文档口径 | 决策 |
 * |---|---|---|---|
 * | `sensenova-6.8-flash-lite` | `[1, 65536]` | 默认 65535，范围一致 | **65536** |
 * | `deepseek-v4-flash` | `[1, 384000]` | 未给范围 | **131072** |
 * | `deepseek-flash`(v4.1) | `[1, 393216]` | 范围一致 | **131072** |
 * | `glm-5.2` | `[1, 131072]` | 范围一致 | **131072** |
 * | `kimi-k3` | `[1, 1048576]` | 默认 128K | **131072** |
 *
 * **为什么取 `min(上限, 131072)` 而不是服务端最大值**：
 * 上报的 `defaultMaxTokens` 会被宿主**物化成真发出去的 `max_tokens`**
 * （`@deepseek-ai/dsh-llm/src/index.ts:881`）。它是**上限**不是**目标** ——
 * 调大不会强制生成长文本；但它是「失控生成」的天花板，而**思考 token 与输出共享
 * 这份预算** ⇒ 上限越高，最坏情况的 TPM 冲击越大。
 * 131072 恰好等于各模型文档给出的「思考模式默认预算」，既不截断思考，也不留
 * 384K / 1M 的尾部风险。规则只有一条，不必逐模型论证。
 *
 * ⚠️ 兜底语义：用户在 agent preset 里设了 `maxTokens` 时会**覆盖**本表
 * （`AgentOptions.maxTokens`，`packages/core/agent/src/runtime-types.ts:26-35`）。
 * 本表只是「没人指定时」的默认值。
 */
export const MODEL_MAX_OUTPUT_OVERRIDES: ReadonlyMap<string, number> = new Map([
  ['sensenova-6.8-flash-lite', 65_536],
  // 6.8-flash：文档 max_tokens 范围 [1,128K] ⇒ min(128K, 131072) = 131072（2026-11-03）。
  ['sensenova-6.8-flash', 131_072],
  ['deepseek-v4-flash', 131_072],
  ['deepseek-flash', 131_072],
  // GLM-5.3（2026-11-12）：文档 max_tokens 默认 65536、范围 [1, 131072] ⇒
  // min(131072, 131072) = 131072（思考与回答共享配额，给足）。
  ['glm-5.3', 131_072],
  ['glm-5.2', 131_072],
  ['kimi-k3', 131_072],
]);

/**
 * 模型级上下文窗口覆盖（token）。
 *
 * 目的与 `MODEL_MAX_OUTPUT_OVERRIDES` 相同：**冷目录下能力不退化**。
 * `resolveModel` 不会主动拉目录（只有 `listModels` 会），因此首次打开模型选择器时
 * 只能拿到 `DEFAULT_CONTEXT_WINDOW`（131072）—— 对全部 5 个模型都是错的
 * （4 个是 1M、lite 是 262144）。目录热时以目录为准（本表不覆盖目录已给的更小值，
 * 见 `resolveModel` 的取值顺序）。
 *
 * 数据来源：2026-09-23 目录实测 + 文档示例，两处一致。
 */
export const MODEL_CONTEXT_OVERRIDES: ReadonlyMap<string, number> = new Map([
  ['sensenova-6.8-flash-lite', 262_144],
  // 6.8-flash：文档「支持 1M 上下文」（2026-11-03）。
  ['sensenova-6.8-flash', 1_048_576],
  ['deepseek-v4-flash', 1_048_576],
  ['deepseek-flash', 1_048_576],
  // GLM-5.3（2026-11-12）：文档「上下文长度最高支持 1M Tokens」。
  ['glm-5.3', 1_048_576],
  ['glm-5.2', 1_048_576],
  ['kimi-k3', 1_048_576],
]);

// ── L2：插件级请求参数默认值 ──────────────────────────────────────────────
//
// 背景：宿主 `GenerateOptions` 只允许传 12 个字段
// （`@deepseek-ai/dsh-llm/src/types.ts:486-526`），**没有** `top_p` / `seed` /
// 频率惩罚 / `do_sample` 等。这些参数在"每次会话可调"这一层**做不到**（要改上游），
// 但可以在**连接级**由插件注入请求体 —— 这就是 L2。
//
// ⚠️ 语义边界：L2 是**连接级默认值**，与 `concurrency` / `queueTimeoutMs` 同性质，
// **不是** per-session 可调项。设置页必须标注清楚，否则会被误认为"改了没反应"。

/** 可由插件注入的请求参数（L2）。 */
export type SensenovaRequestParamKey =
  | 'top_p' | 'frequency_penalty' | 'presence_penalty' | 'seed' | 'do_sample';

/**
 * 每模型允许注入的 L2 参数白名单。
 *
 * 🔴 **2026-09-23 Phase 0 实测得出 —— 绝不能"把文档里所有参数一次性注入"**：
 *
 * - **`kimi-k3` 全部排除**：传 `frequency_penalty: 0.5` → 400
 *   `field FrequencyPenalty invalid, only 0 is allowed for this model`；
 *   其文档还写明 `temperature` 固定 1、`top_p` 固定 0.95 ⇒ 注入只会制造失败。
 * - **`n` 不在候选集里**：实测 v4 / v4.1 / kimi 上 `n:2` 被**静默降到 1**
 *   （`choices.length === 1`），只在 lite 真生效；而且它是 v4
 *   「`n` + `parallel_tool_calls` + `response_format` 三者同时 → 400」的参与者。
 *   DSH 不需要多候选 ⇒ **不提供该参数**。
 * - **`do_sample` 只有 glm-5.2 有**（其文档独有字段）。
 * - `8.9-flash-lite` / `deepseek-v4-flash` / `deepseek-flash` / `glm-5.2`
 *   的 `top_p` + 频率惩罚 + 存在惩罚 + `seed` 组合实测 **200 通过**。
 * - 表外模型（未来新增）**一律不注入**：宁可少发，不要因未知能力吃 400。
 */
export const MODEL_L2_PARAM_SUPPORT: ReadonlyMap<string, ReadonlySet<SensenovaRequestParamKey>> = new Map([
  ['sensenova-6.8-flash-lite', new Set<SensenovaRequestParamKey>(['top_p', 'frequency_penalty', 'presence_penalty', 'seed'])],
  // 6.8-flash：文档支持 top_p / presence_penalty / frequency_penalty / seed /
  // repetition_penalty（新增）/ parallel_tool_calls（2026-11-03）。L2 注入点与其余
  // 视觉模型一致；repetition_penalty 不在宿主 GenerateOptions，不提供 L2 注入。
  ['sensenova-6.8-flash', new Set<SensenovaRequestParamKey>(['top_p', 'frequency_penalty', 'presence_penalty', 'seed'])],
  ['deepseek-v4-flash', new Set<SensenovaRequestParamKey>(['top_p', 'frequency_penalty', 'presence_penalty', 'seed'])],
  ['deepseek-flash', new Set<SensenovaRequestParamKey>(['top_p', 'frequency_penalty', 'presence_penalty', 'seed'])],
  // GLM-5.3（2026-11-12）：文档「请求参数」表只列 top_p / temperature / do_sample，
  // **没有** frequency_penalty / presence_penalty / seed ⇒ 按「文档没写就不注入」收敛，
  // 免得多发未知字段吃 400（与 kimi-k3 全部排除同一思路）。
  ['glm-5.3', new Set<SensenovaRequestParamKey>(['top_p', 'do_sample'])],
  ['glm-5.2', new Set<SensenovaRequestParamKey>(['top_p', 'frequency_penalty', 'presence_penalty', 'seed', 'do_sample'])],
  ['kimi-k3', new Set<SensenovaRequestParamKey>()],
]);

/** L2 参数的连接级取值（全部可选；未设置即不注入）。 */
export interface SensenovaRequestParams {
  /** 核采样阈值；思考模式下服务端会把 < 0.95 抬到 0.95，非思考模式固定 1.0 并被忽略。 */
  topP?: number;
  /** 频率惩罚。思考模式下不生效（服务端不报错）。 */
  frequencyPenalty?: number;
  /** 存在惩罚。思考模式下不生效（服务端不报错）。 */
  presencePenalty?: number;
  /** 随机种子（Beta）。 */
  seed?: number;
  /** 仅 GLM 系（5.2 / 5.3）：`false` 时忽略 temperature/top_p，输出更稳定（适合代码/翻译）。 */
  doSample?: boolean;
}

/**
 * 按模型白名单过滤 L2 参数，产出可直接并入请求体的字段。
 *
 * @param model - wire 模型 id。
 * @param params - 连接级配置取值。
 * @returns 仅含该模型允许且确实配置了的字段；表外模型返回空对象。
 */
export function l2ParamsFor(model: string, params: SensenovaRequestParams): Record<string, unknown> {
  const allowed = MODEL_L2_PARAM_SUPPORT.get(model);
  if (allowed === undefined) return {};
  const out: Record<string, unknown> = {};
  if (allowed.has('top_p') && params.topP !== undefined) out.top_p = params.topP;
  if (allowed.has('frequency_penalty') && params.frequencyPenalty !== undefined) out.frequency_penalty = params.frequencyPenalty;
  if (allowed.has('presence_penalty') && params.presencePenalty !== undefined) out.presence_penalty = params.presencePenalty;
  if (allowed.has('seed') && params.seed !== undefined) out.seed = params.seed;
  if (allowed.has('do_sample') && params.doSample !== undefined) out.do_sample = params.doSample;
  return out;
}

/** 0.1.5 的每请求图片预算形状（`ImageRequestPolicy`：像素总量 + 编码字节目标）。 */
export interface ImageRequestPolicyLike {
  maxPixels: number;
  maxBytes: number;
}

/**
 * 0.1.6 的每请求图片目标形状（`ImageRequestTarget`：目标边长 + 编码字节目标）。
 *
 * 🔴 **0.1.6 的破坏性变更点**：`AttachmentStore.readImageRequest` 的第二参数由
 * `ImageRequestPolicy {maxPixels,maxBytes}` 改为 `ImageRequestTarget {width,height,maxBytes}`
 * （harness commit `ba30b73f7b`「求解器留在 llm-deepseek，存储层只接收目标尺寸」）。
 * 存储层用 `checkedInteger(target.width)` 强校验，传旧形状必然抛
 * `INVALID_ATTACHMENT_REF`（"Image request width must be a positive integer."）。
 */
export interface ImageRequestTargetLike {
  width: number;
  height: number;
  maxBytes: number;
}

/**
 * 0.3.0 的每请求图片目标形状（`ImageRequestTarget`）。
 *
 * 🔴 **0.3.0 的破坏性变更点**：`maxBytes` 拆成两个字段 ——
 * `maxImageBytes`（硬上限，成功结果永不超它）与 `imageTargetBytes`（偏好目标，
 * 超过它只会重编码、不降分辨率）。存储层用 `checkedInteger(target.maxImageBytes)`
 * 与 `checkedInteger(target.imageTargetBytes)` 强校验，缺字段必然抛错
 * （`packages/attachment/attachment-local/src/request-image.ts`）。
 */
export interface ImageRequestTargetV3Like {
  width: number;
  height: number;
  maxImageBytes: number;
  imageTargetBytes: number;
}

/**
 * 默认图片预算（对齐 DSH llm-pi-ai 默认：2048² 像素 / 1MB 编码目标）。
 *
 * 2026-09-17：此前 adapter.ts 与 index.ts 各写了一份字面量（值相同），
 * `tsc --noEmit` 的 `noUnusedLocals` 把 adapter 这份判为死代码。改为导出后由
 * index.ts 引用，既消除重复又保留单一事实来源。
 */
export const DEFAULT_IMAGE_POLICY: ImageRequestPolicyLike = { maxPixels: 2048 * 2048, maxBytes: 1024 * 1024 };

/**
 * 由图片自身尺寸求出请求目标，并**同时带上三代字段** ⇒ 同一份返回值在
 * 0.1.5（读 `maxPixels`/`maxBytes`）、0.1.6（读 `width`/`height`/`maxBytes`）
 * 与 0.3.0（读 `width`/`height`/`maxImageBytes`/`imageTargetBytes`）上都能通过校验，
 * 降级回旧版本不必回滚本文件。
 *
 * 尺寸投影刻意复刻 harness `@deepseek-ai/dsh-attachment` 的 `requestImageDimensions()`
 * （`packages/attachment/attachment/src/request-projection.ts`）：按 `maxPixels` 等比
 * 缩放、长边取地板/短边取四舍五入、再逐像素回退直到不超预算。**不 import 那个包**是
 * 为了不新增外部依赖（tsdown 的 external 约定）；代价是这段数学必须与上游保持一致。
 *
 * @param ref - 持久化图片引用（至少含 `width`/`height`）。
 * @param maxPixels - 像素总量预算；缺省 `DEFAULT_IMAGE_POLICY.maxPixels`。
 * @param maxBytes - 编码字节目标；缺省 `DEFAULT_IMAGE_POLICY.maxBytes`。
 * @returns 0.3.0 形状 + `maxBytes`/`maxPixels` 兼容字段。
 */
export function requestImageTarget(
  ref: Pick<ImageAttachmentRefLike, 'width' | 'height'>,
  maxPixels: number = DEFAULT_IMAGE_POLICY.maxPixels,
  maxBytes: number = DEFAULT_IMAGE_POLICY.maxBytes,
): ImageRequestTargetLike & ImageRequestTargetV3Like & { maxPixels: number } {
  const { width, height } = ref;
  /**
   * 同一份返回值携带三代字段：0.1.5 读 `maxPixels`/`maxBytes`，0.1.6 读
   * `width`/`height`/`maxBytes`，0.3.0 读 `width`/`height`/`maxImageBytes`/`imageTargetBytes`。
   * 偏好目标取与硬上限相同 ⇒ 不额外压缩，只做尺寸投影。
   */
  const target = (targetWidth: number, targetHeight: number) => ({
    width: targetWidth,
    height: targetHeight,
    maxBytes,
    maxPixels,
    maxImageBytes: maxBytes,
    imageTargetBytes: maxBytes,
  });
  // 尺寸异常（缺字段/非正）时退回 1×1 的正整数目标：宁可变糊，也不要因校验抛错丢掉整张图。
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return target(1, 1);
  }
  const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)));
  if (scale === 1) return target(width, height);
  if (width >= height) {
    let projectedWidth = Math.max(1, Math.floor(width * scale));
    let projectedHeight = Math.max(1, Math.round((projectedWidth * height) / width));
    while (projectedWidth * projectedHeight > maxPixels && projectedWidth > 1) {
      projectedWidth -= 1;
      projectedHeight = Math.max(1, Math.round((projectedWidth * height) / width));
    }
    return target(projectedWidth, projectedHeight);
  }
  let projectedHeight = Math.max(1, Math.floor(height * scale));
  let projectedWidth = Math.max(1, Math.round((projectedHeight * width) / height));
  while (projectedWidth * projectedHeight > maxPixels && projectedHeight > 1) {
    projectedHeight -= 1;
    projectedWidth = Math.max(1, Math.round((projectedHeight * width) / height));
  }
  return target(projectedWidth, projectedHeight);
}

/** DSH 持久化图片引用的最小结构（对齐 @deepseek-ai/dsh-attachment 的 ImageAttachmentRef）。 */
export interface ImageAttachmentRefLike {
  attachmentId: string;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
  name?: string;
}

/**
 * 附件服务的图片读取子集（对齐 DSH `AttachmentStore.readImageRequest`）。
 *
 * ⚠️ 第二参数刻意写成**三代形状可选**（0.1.5 的 `maxPixels` + 0.1.6 的 `width`/`height`/`maxBytes`
 * + 0.3.0 的 `maxImageBytes`/`imageTargetBytes`）。
 * 本文件不 import `@deepseek-ai/dsh-attachment` 的类型（避免新增包依赖）⇒
 * **上游契约漂移 `tsc` 完全看不见**：2026-09-20 的读图全线失效就是这样漏过去的
 * （详见 `requestImageTarget` 注释）。改这里时**必须人工比对**上游 `types.ts`。
 */
export interface ImageAttachmentsLike {
  readImageRequest(
    ref: ImageAttachmentRefLike,
    target: Partial<ImageRequestPolicyLike>
      & Partial<ImageRequestTargetLike>
      & Partial<ImageRequestTargetV3Like>
      & { maxBytes: number },
    signal?: AbortSignal,
  ): Promise<{ mediaType: string; data: Uint8Array }>;
}

/**
 * 造出 adapter 的 `resolveImage` 依赖：把宿主持久化附件读成请求字节。
 *
 * 抽成独立函数（而不是写成 `index.ts` 里 deps 字面量中的内联箭头函数）是为了**可测**：
 * 回归护栏必须贴着真实的 `readImageRequest` 调用点断言第二参数形状；若改成 mock
 * `resolveImage` 自身，就永远测不到「契约漂移」这一类失效（本插件 160 个单测当年
 * 全绿却线上全丢图，正是这个盲区）。
 *
 * @param getAttachments - 取当前附件服务；未挂载时返回 undefined。
 * @returns 单图解析函数；附件服务缺失时返回 undefined（该图被跳过，正文仍发出）。
 */
export function createResolveImage(
  getAttachments: () => ImageAttachmentsLike | undefined,
): (ref: ImageAttachmentRefLike, signal?: AbortSignal) => Promise<{ mediaType: string; data: Uint8Array } | undefined> {
  return async (ref, signal) => {
    const attachments = getAttachments();
    if (attachments === undefined) return undefined;
    const image = await attachments.readImageRequest(ref, requestImageTarget(ref), signal);
    return { mediaType: image.mediaType, data: image.data };
  };
}

export interface SensenovaAdapterDeps {
  /** 每请求的连接事实（apiBase、账户数、并发上限、配额轮换开关）。 */
  options: () => SensenovaConnection;
  /**
   * 解析一个可用 key（无可解析 key 时抛 MISSING_CREDENTIAL）。
   *
   * `hint.preferredKey` 是**偏好**而非强制：实现（`index.ts`）会把它交给 key 池校验，
   * 仅当该 key 仍处于运行态时才采纳，否则回落到运行态的正确一把。这是「会话粘性」不退化成
   * 死锁的关键 —— 粘住的 key 若已被踢入阻塞态或被 401 移除，会自动让位。
   */
  resolveApiKey: (
    connection: SensenovaConnection,
    hint?: { preferredKey?: string },
  ) => Promise<string>;
  /**
   * 轮换到下一个 key：401（'invalid-credential'）永久禁用被拒账号并从池中移除；
   * 配额类 429（'quota-exhausted'）不写任何账号状态，仅用于换 key（design D5）。
   *
   * @param exclude - 本轮已试过的 key（适配器的 `tried`）。池会跳过它们，并在运行态
   *   候选耗尽时借用阻塞态中「阻塞最久」的一把（**不改变其相位**）。
   * @returns undefined 表示无更多可试的 key。
   */
  rotateApiKey: (
    rejectedKey: string,
    rejection: 'invalid-credential' | 'quota-exhausted',
    exclude?: ReadonlySet<string>,
  ) => Promise<string | undefined>;
  /**
   * 上报一次限流分类，由 `index.ts` 转交 key 池处理（2026-09-27 新增）。
   *
   * **只有 `'tpm'` 会累计连续命中并在达阈值时把该 key 踢出运行态**；`'rpm'` / `'rate'`
   * 只记不踢（它们是秒级桶、15s 量级自愈，踢掉只会白白损失该 key 上的 prompt cache）。
   *
   * @returns 池的两态把数与本次是否发生踢出；未注入时返回 undefined（纯 adapter 单测场景）。
   */
  reportRateLimit?: (
    key: string,
    kind: 'tpm' | 'rpm' | 'rate',
  ) => { kicked: boolean; running: number; blocked: number } | undefined;
  /**
   * 上报一次成功（agent 请求拿到 2xx）。池据此清零该 key 的连续命中计数；若它正处于
   * 阻塞态（被本轮借用后打成功）⇒ 立即挂回运行态末尾（2026-09-27 新增）。
   */
  reportSuccess?: (key: string) => void;
  /**
   * 反查一个 key 的**可读描述**（账户名 + credential-ref 名），仅供限流事件的
   * `accountLabel` / `accountRef` 两个展示字段使用（2026-09-27 新增）。
   *
   * 为什么用旁路反查而不是改 `resolveApiKey` 的返回值：后者会让 `stream()` 里的
   * `apiKey` 从 `string` 变成对象，牵动并发闸、`Bearer` 拼接、`tried` 集合、粘性映射
   * 等 10 余处；旁路索引把改动隔离在「事件写入」这一个点上。
   */
  describeKey?: (key: string) => { label: string; ref: string } | undefined;
  /**
   * 实时 key 事件（2026-11-03）：把「这一把 key 开始发请求 / 撞了 429」交给宿主，
   * 由设置页的 key 网格按真实节奏闪绿/红（与「演示红/绿」共用同一套动画）。
   *
   * 可选：未注入（单测、无 UI 的 profile）时静默，不影响请求路径。
   */
  onKeyEvent?: (event: { key: string; kind: 'start' | 'rate-limit' }) => void;
  fetchImpl?: typeof fetch;
  /** 每 key 并发闸；缺省为进程内实例（可注入以利测试）。 */
  concurrencyGate?: KeyedConcurrencyGate;
  /** 三段超时注入（测试用）；缺省为生产常量。 */
  timeouts?: SensenovaTimeouts;
  /**
   * 图片字节解析（视觉模型需要）：把宿主持久化附件引用读成请求用字节。
   * 缺省或返回 undefined 时，该图片被静默跳过（正文仍按纯文本发送）。
   */
  resolveImage?: (
    ref: ImageAttachmentRefLike,
    signal?: AbortSignal,
  ) => Promise<{ mediaType: string; data: Uint8Array } | undefined>;
  /**
   * 每请求图片预算（缺省 `DEFAULT_IMAGE_POLICY`）。
   *
   * ⚠️ **当前 adapter 侧并未读取本字段**：图片预算是 `index.ts` 通过
   * `createResolveImage()` → `attachments.readImageRequest(ref, requestImageTarget(ref), signal)`
   * 下发的（见 `resolveImage`）。保留该字段是为了 adapter 将来需要自行重编码图片时
   * 有注入点；2026-09-17 的类型检查把上一版注释里的"缺省值"说法纠正为事实描述。
   */
  imagePolicy?: () => ImageRequestPolicyLike;
  /**
   * 限流事件记录器（W4）。**刻意做成 thunk**：`errorLog` 开关属于「每请求读」的
   * 配置，而不是注册时被捕获的事实 —— 用函数读取，用户关掉开关后无需
   * `registration.replace()` 即刻停止记录。返回 undefined 表示不记录。
   */
  errorLog?: () => SenseNovaErrorLog | undefined;
  /**
   * 组池（v0.5 P1）：单位请求组调度器。**刻意做成 thunk** —— 与 `errorLog` 同理，
   * 组调度是「每请求读」的配置：注入 undefined（未配置 scheduling 或开关关闭时）则
   * 本 adapter 保持 P0 行为（gate 以 apiKey 为键、无组轮换、无 AIMD 组间隙）。
   */
  groupPool?: () => SensenovaGroupPool | undefined;
  /** AIMD 组间隙控制器（v0.5 P1：任何组撞 429 → ×1.5，8s 无 429 → ×0.95）。 */
  groupGap?: () => GroupGapController | undefined;
}

/** 目录条目：宿主所需的能力元数据快照（listModels 后缓存，resolveModel 消费）。 */
interface CatalogEntry {
  id: string;
  name: string;
  inputModalities: readonly ModelModality[];
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: LlmModelReasoningInfo;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function toNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** 把模型 id 标准化为可读显示名：显式映射优先，否则按品牌前缀回退。 */
function displayNameFor(id: string): string {
  const override = DISPLAY_NAME_OVERRIDES.get(id);
  if (override !== undefined) return override;
  const normalized = id.trim();
  // 回退规则：按连字符/下划线切词（点号属于版本号，如 6.8、u1.5，需保留），
  // 再按大写边界切词，首字母大写其余小写。
  const words = normalized
    .split(/[-_]+/)
    .filter((part) => part !== '')
    .flatMap((part) => part.split(/(?<=[a-z0-9])(?=[A-Z])/));
  if (words.length === 0) return normalized;
  const titled = words.map((word) => (word.length > 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word));
  return titled.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * 拆出一条消息的文本与图片，供 OpenAI 多模态 content 数组使用（user 与 tool 共用）。
 *
 * 0.4.0 的 read_image / document_render / CUA 截图都把 image 块放在 `role:'tool'`
 * 的一等消息 content 里；旧实现只把 tool 结果拼成纯文本字符串，非 offload 图被静默
 * 丢弃（模型只能看到摘要文字，读不到像素）。这里统一处理：非 offload 图按附件 id
 * 从 imageData 取 data URL；offloaded 图不发字节，按 0.1.6 契约并入占位文本。
 */
function openAiMessageParts(
  message: RequestMessage,
  imageData: ReadonlyMap<string, string>,
): { images: string[]; text: string } {
  const images: string[] = [];
  const omitted: string[] = [];
  for (const block of message.content) {
    if (block.type !== 'image') continue;
    if (isOffloadedImage(block)) {
      omitted.push(offloadedImageText(block.attachment));
      continue;
    }
    const url = imageData.get(block.attachment.attachmentId);
    if (url !== undefined) images.push(url);
  }
  const text = [flattenText(message), ...omitted].filter((part) => part !== '').join('\n');
  return { images, text };
}

/** 拼出某条消息的可见文本（`RequestMessage` 含无身份的 `RequestUserInput`，两者都有 `content`）。 */
function flattenText(message: RequestMessage): string {
  return message.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
}

/**
 * 该图片块是否被宿主标记为「本条请求不要发送」。
 *
 * 刻意不写成 `block.offloaded === true`：`ImageBlock.offloaded` 是 **0.1.6 新增**的
 * 字段（0.1.5 的 `ImageBlock` 只有 `type` + `attachment`）。经这个结构化参数读取，
 * 本文件在 0.1.5 与 0.1.6 的类型下都能通过 `tsc`；运行时在 0.1.5 上恒为 `false`，
 * 行为退化为改动前的样子 ⇒ **降级回 0.1.5 不需要回滚本插件的源码**。
 */
function isOffloadedImage(block: { offloaded?: unknown }): boolean {
  return block.offloaded === true;
}

/**
 * 收集一条消息内容里的图片引用。
 *
 * ⚠️ **0.1.7 起不再递归**：`ToolResultBlock` 已从 `ContentBlockMap` 移除，工具结果
 * 成了一等消息（`role: 'tool'`）⇒ 图片只出现在各消息内容的**顶层**，没有嵌套层级。
 * 上层按消息逐条调用本函数，因此工具消息里的图片同样会被收到。
 *
 * ⚠️ **跳过被 offload 的图片**：那是宿主持久化的「本条请求不要再发图」决定（由
 * `compaction-image-offload` 在官方路由触发 `IMAGE_OFFLOAD_REQUIRED` 后写下的
 * `image/offload` 事件投影而来）。0.1.6 的契约是**每条路由**都为这些出现位置发送
 * 占位文本（见 `ImageBlock.offloaded` 的注释）。若这里照样去解析并发送字节，就会
 * 把宿主刻意省掉的图片重新塞回请求里 —— 既违背决定，又可能直接撑爆请求体
 * （本路由没有任何总字节预算）。
 */
function collectImageRefs(
  blocks: readonly ContentBlock[],
  refs: Map<string, ImageAttachmentRefLike>,
): void {
  for (const block of blocks) {
    if (block.type === 'image' && !isOffloadedImage(block)) {
      refs.set(block.attachment.attachmentId, block.attachment);
    }
  }
}

/**
 * 把消息历史里的图片预解析为 Base64 Data-URL。
 * kimi-k3 只接受 `data:image/...;base64,...`（不支持公网 URL），6.8-flash-lite
 * 同样接受 Base64，故统一按 data URL 发送；单图解析失败只跳过该图，不打断请求。
 */
async function prepareImageDataUrls(
  messages: readonly RequestMessage[],
  resolveImage: SensenovaAdapterDeps['resolveImage'],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const refs = new Map<string, ImageAttachmentRefLike>();
  for (const message of messages) collectImageRefs(message.content, refs);
  const out = new Map<string, string>();
  if (refs.size === 0 || resolveImage === undefined) return out;
  for (const ref of refs.values()) {
    try {
      const resolved = await resolveImage(ref, signal);
      if (resolved !== undefined) {
        out.set(ref.attachmentId, `data:${resolved.mediaType};base64,${Buffer.from(resolved.data).toString('base64')}`);
      }
    } catch {
      // 单图解析失败不打断整次请求：跳过该图，正文仍按纯文本发送。
    }
  }
  return out;
}

/** 从目录条目读取一个正数能力字段（按优先级），缺失/非法返回 undefined。 */
function firstPositiveNumber(raw: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

function firstContextField(raw: Record<string, unknown>): number | undefined {
  return firstPositiveNumber(raw, ['context_length', 'context_window', 'max_context_length', 'contextLength']);
}

function firstMaxOutputField(raw: Record<string, unknown>): number | undefined {
  // max_output_length 是 SenseNova /models 目录的实际字段名，置首优先；OpenAI 风格字段保留兜底。
  return firstPositiveNumber(raw, ['max_output_length', 'max_tokens', 'max_output_tokens', 'max_completion_tokens', 'maxTokens', 'maxOutputTokens', 'maxCompletionTokens']);
}

/**
 * 解析一个模型的输出预算：**静态覆盖表优先，目录字段兜底**。
 *
 * ⚠️ 目录的 `max_output_length` 被证实不可信（2026-09-23 实测：8/9 模型都是
 * `65536` 占位值，把 v4.1 的 131072 与 kimi 的 128K 都压成一半）。
 * 因此**已知模型一律走 `MODEL_MAX_OUTPUT_OVERRIDES`**，只有表外的新模型才回落目录值。
 */
function maxOutputFor(raw: Record<string, unknown>, modelId: string): number | undefined {
  return MODEL_MAX_OUTPUT_OVERRIDES.get(modelId) ?? firstMaxOutputField(raw);
}

/**
 * 把目录声明的输入模态映射为宿主 ModelModality 列表；未声明时回退 ['text']。
 * 另按 DOCUMENTED_VISION_MODELS 修正滞后的元数据（补 image）。
 */
function inputModalitiesFrom(raw: Record<string, unknown>, modelId?: string): readonly ModelModality[] {
  const declared = raw.input_modalities;
  const modalities: ModelModality[] = [];
  if (Array.isArray(declared)) {
    for (const item of declared) {
      const modality = toString(item);
      if (modality === 'text' || modality === 'image') {
        if (!modalities.includes(modality)) modalities.push(modality);
      }
    }
  }
  // 文档已确认的视觉模型：元数据缺 image 时补上，否则宿主的 image admission gate
  // （llm 服务）会把图片投影成文本占位，请求里根本不会带图。
  if (modelId !== undefined && DOCUMENTED_VISION_MODELS.has(modelId) && !modalities.includes('image')) {
    modalities.push('image');
  }
  if (!modalities.includes('text')) modalities.unshift('text');
  return modalities;
}

/** 读取目录中的 effort 词表字段；返回字符串数组或 undefined（无明确词表）。 */
function effortListField(raw: Record<string, unknown>): readonly string[] | undefined {
  for (const key of ['reasoning_efforts', 'reasoning_levels']) {
    const value = raw[key];
    if (Array.isArray(value)) {
      const efforts = value.filter((item): item is string => typeof item === 'string' && item !== '');
      if (efforts.length > 0) return efforts;
    }
  }
  return undefined;
}

/** 读取嵌套 reasoning.efforts / thinking.efforts 词表；返回字符串数组或 undefined。 */
function nestedEffortListField(raw: Record<string, unknown>): readonly string[] | undefined {
  for (const key of ['reasoning', 'thinking']) {
    const holder = raw[key];
    if (!isRecord(holder)) continue;
    const efforts = holder.efforts;
    if (Array.isArray(efforts)) {
      const list = efforts.filter((item): item is string => typeof item === 'string' && item !== '');
      if (list.length > 0) return list;
    }
  }
  return undefined;
}

/** 读取目录中的默认 effort 字段；返回字符串或 undefined。 */
function defaultEffortField(raw: Record<string, unknown>): string | undefined {
  const direct = raw.default_reasoning_effort;
  if (typeof direct === 'string' && direct !== '') return direct;
  for (const key of ['reasoning', 'thinking']) {
    const holder = raw[key];
    if (isRecord(holder)) {
      const value = holder.defaultEffort ?? holder.default_effort;
      if (typeof value === 'string' && value !== '') return value;
    }
  }
  return undefined;
}

/**
 * 目录是否**明确排除** reasoning。
 *
 * 🔴 2026-09-23 语义修正（取代原 `hasReasoningSupport`）：旧逻辑要求「目录必须
 * **声明**支持 reasoning」才允许静态表生效。但 Phase 0 实测目录 9/9 模型**都不给
 * effort 词表**，而部分目录条目压根没有 `supported_features` 字段 —— 旧逻辑会把
 * 「沉默」误判成「不支持」，冷目录下档位选择器因此消失。
 *
 * 新语义：**只有目录明确列出 `supported_features` 且其中不含 `reasoning`** 才拦下
 * 静态表；其余情形（没条目、条目里没这个字段、条目声明了 reasoning）都放行。
 * 也就是说：目录的「沉默」不等于「否定」。
 *
 * @returns true = 目录明确说不支持 reasoning，应隐藏档位。
 */
function catalogExcludesReasoning(raw: Record<string, unknown>): boolean {
  const features = raw.supported_features;
  return Array.isArray(features) && !features.includes('reasoning');
}

/**
 * 档位展示元数据：wire 原值 → 用户可读文案。
 *
 * 🔴 2026-09-23 新增。此前 `name` 直接取 wire 原值 ⇒ 选择器里显示小写 `none`，
 * 排在 `low/medium/high` **之后**、且无任何说明。实测这正是用户「感觉插件没提供
 * 思考开关」的真实原因 —— **开关一直存在，只是长成了裸标识符 + 末位**。
 * 对齐官方 `llm-deepseek` 的 `Off / Low / High / Max` 范式
 * （`packages/llm/llm-deepseek/src/model-info.ts:9-40`）。
 *
 * ⚠️ **只有 `name`/`description` 可以改，`id` 必须是 wire 原值** ——
 * 本适配器把 `reasoningEffort` 原样透传进请求体（`buildOpenAiBody`），
 * 所以 id 写错（例如照抄官方的 `off`）会被服务端 400 拒掉。
 *
 * 文案语言：`name` 用英文（选择器里空间紧、且与官方 UI 一致），
 * `description` 用中文（说明槽位给母语收益最大）。适配器层拿不到客户端 locale，
 * 这两处**无法**走插件的 zh/en 本地化。
 */
export const EFFORT_LABELS: ReadonlyMap<string, { name: string; description: string }> = new Map([
  ['none', { name: 'Off', description: '关闭思考通道，直接作答。适合简单问答、内容提取、格式转换，延迟最低。' }],
  ['minimal', { name: 'Minimal', description: '最轻量思考。glm-5.2 / kimi-k3 / v4.1 / 6.8-flash 接受；GLM-5.3 不接受（只有 low/high/max）。' }],
  ['low', { name: 'Low', description: '轻度推理，延迟与 token 消耗较低。适合简单任务与延迟敏感场景。' }],
  ['medium', { name: 'Medium', description: '中等推理，在速度与效果之间平衡。适合一般分析与内容生成。' }],
  ['high', { name: 'High', description: '增强推理，多数模型的服务端默认档。适合常规推理、代码生成。' }],
  ['xhigh', { name: 'Extra High', description: '更高强度推理。是 6.8-flash-lite 与 v4-flash 的服务端上限档。' }],
  ['max', { name: 'Max', description: '深度推理，消耗最多 token 与时间。适合复杂推理、长程任务。' }],
]);

/**
 * 解析一个模型的可选档位。
 *
 * 优先级：**目录词表 > 静态表**。目录词表实测从未出现过（9/9 模型都不给
 * `reasoning_efforts`/`reasoning_levels`），所以实际全部走静态表。
 *
 * ⚠️ 冷目录必须也能给出档位：`resolveModel` 不会主动拉目录（只有 `listModels` 会），
 * 因此首次打开模型选择器时 `raw` 是空记录。空记录 ⇒ 信任静态表；
 * 有记录但未声明 reasoning ⇒ 尊重目录（不放档位）。
 */
function reasoningInfoFrom(raw: Record<string, unknown>, modelId: string): LlmModelReasoningInfo | undefined {
  const efforts = effortListField(raw) ?? nestedEffortListField(raw);
  const knownEfforts = KNOWN_EFFORTS.get(modelId);
  const selectedEfforts = efforts ?? (
    knownEfforts !== undefined && !catalogExcludesReasoning(raw) ? knownEfforts : undefined
  );
  if (selectedEfforts === undefined || selectedEfforts.length === 0) return undefined;
  const infos = selectedEfforts.map((effort) => {
    const label = EFFORT_LABELS.get(effort);
    return {
      id: ReasoningEffortId(effort),
      name: label?.name ?? effort,
      ...(label !== undefined ? { description: label.description } : {}),
    };
  });
  const defaultEffort = efforts !== undefined ? defaultEffortField(raw) : undefined;
  const defaultId = defaultEffort !== undefined && selectedEfforts.includes(defaultEffort)
    ? ReasoningEffortId(defaultEffort)
    : undefined;
  return {
    efforts: infos,
    ...(defaultId !== undefined ? { defaultEffort: defaultId } : {}),
  };
}

/** 解析 OpenAI 模型目录为目录条目；应用自动过滤与手动 include/exclude 覆盖。 */
function parseCatalog(value: unknown, failedModels: ReadonlySet<string>, selection: ModelSelection): CatalogEntry[] {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new LlmError('llm-sensenova: unexpected models response shape', failureCode('PROVIDER_PROTOCOL_ERROR'));
  }
  const include = new Set(selection.include);
  const exclude = new Set(selection.exclude);
  const out: CatalogEntry[] = [];
  for (const raw of value.data) {
    if (!isRecord(raw)) continue;
    const id = toString(raw.id);
    if (id === undefined || id === '') continue;
    // 1) image-only 永远排除：output_modalities 必须含 text，否则不可进入 chat 选择器。
    const output = raw.output_modalities;
    const outputsText = Array.isArray(output) ? output.some((item) => toString(item) === 'text') : false;
    if (!outputsText) continue;
    // 2) 显式 exclude 优先（即使 include 也排除）。
    if (exclude.has(id)) continue;
    // 3) 显式 include 可重新加入目录中的已知/失败 stale 文本模型。
    // 4) 否则按已知不可路由清单与失败缓存过滤。
    if (!include.has(id)) {
      if (KNOWN_UNROUTABLE_MODELS.has(id)) continue;
      if (failedModels.has(id)) continue;
    }
    const contextWindow = firstContextField(raw);
    const maxOutputTokens = maxOutputFor(raw, id);
    const reasoning = reasoningInfoFrom(raw, id);
    out.push({
      id,
      name: displayNameFor(id),
      inputModalities: inputModalitiesFrom(raw, id),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
    });
  }
  return out;
}

/** 把 OpenAI 消息历史翻译为 OpenAI 请求体消息数组（imageData：附件 id → Base64 Data-URL）。 */
function toOpenAiMessages(options: GenerateOptions, imageData: ReadonlyMap<string, string>): unknown[] {
  const systemParts: string[] = [];
  if (options.system !== undefined && options.system !== '') systemParts.push(options.system);
  for (const message of options.messages) {
    // `developer` 是 0.1.7 新增的角色（0.1.6 只有 system/user/assistant）。官方 DeepSeek
    // 适配器对线协议**刻意推迟**它（`unsupported('developer message')`）；本适配器选择把它
    // 折进系统前缀 —— 指令不丢，且不必为 SenseNova 未验证的 wire role 冒险。
    if (message.role === 'system' || message.role === 'developer') systemParts.push(flattenText(message));
  }
  const systemText = systemParts.filter(Boolean).join('\n\n');

  const messages: unknown[] = [];
  if (systemText !== '') messages.push({ role: 'system', content: systemText });
  // 历史 assistant tool-call 清洗状态：SenseNova 会对 name/arguments 为空的 tool_call 报 400
  // （invalid tool_call function, function/name/arguments cannot be empty）。
  // 上轮失败产生的空 tool_call 不能原样回放：name 为空的调用直接丢弃（含其孤立 tool-result），
  // arguments 空串补 '{}'，id 空串合成稳定 id 并让对应 tool-result 跟随映射。
  const toolCallIdRemap = new Map<string, string>();
  let syntheticToolCallSeq = 0;
  for (const message of options.messages) {
    if (message.role === 'system' || message.role === 'developer') continue;
    // 🆕 0.1.7：工具结果成了**一等消息**（`role: 'tool'`，带 `toolCallId`/`isError`），
    // 不再是嵌在 user content 里的 `tool-result` 块。只回放能映射到已登记 tool_call 的
    // 结果：孤立结果与映射不到的坏历史 id 直接丢弃，避免 SenseNova 报 400。
    if (message.role === 'tool') {
      const remappedId = toolCallIdRemap.get(message.toolCallId);
      if (remappedId === undefined) continue;
      const { images, text } = openAiMessageParts(message, imageData);
      messages.push({
        role: 'tool',
        tool_call_id: remappedId,
        // 有图时 content 必须是 OpenAI 多模态数组（SenseNova 实测 4 个视觉模型都接受
        // role:'tool' + image_url；只发文字会让工具看图的模型拿不到像素）。
        content: images.length > 0
          ? [
              ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
              ...(text !== '' ? [{ type: 'text', text }] : []),
            ]
          : text || '(no output)',
      });
      continue;
    }
    if (message.role === 'assistant') {
      const text = flattenText(message);
      const toolCalls = message.content.filter((block): block is ToolCallBlock => block.type === 'tool-call');
      const sanitizedCalls = [];
      for (const call of toolCalls) {
        if (call.name === '' || call.name === undefined) {
          continue; // name 为空的失败 tool_call 丢弃；其 tool-result 因映射不到 id 同步被丢弃
        }
        syntheticToolCallSeq += 1;
        const keptId = call.id !== '' && call.id !== undefined ? call.id : `sensenova-sanitized-${syntheticToolCallSeq}`;
        toolCallIdRemap.set(call.id, keptId);
        sanitizedCalls.push({
          id: keptId,
          type: 'function',
          function: { name: call.name, arguments: call.arguments !== '' && call.arguments !== undefined ? call.arguments : '{}' },
        });
      }
      if (text === '' && sanitizedCalls.length === 0) continue; // 空壳 assistant 消息（content:null 且无 tool_calls）同样会被拒收
      const entry: Record<string, unknown> = { role: 'assistant', content: text !== '' ? text : null };
      if (sanitizedCalls.length > 0) entry.tool_calls = sanitizedCalls;
      messages.push(entry);
      continue;
    }
    // 余下只有 user 角色：文本 + 图片（工具结果已在上面 `role === 'tool'` 分支处理，
    // 0.1.7 起不再嵌在 user content 里）。
    const { images, text: bodyText } = openAiMessageParts(message, imageData);
    if (images.length > 0) {
      // 有图必须发 content 数组（kimi-k3 强制要求）；图片在前、文本在后（官方示例顺序）。
      messages.push({
        role: 'user',
        content: [
          ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
          ...(bodyText !== '' ? [{ type: 'text', text: bodyText }] : []),
        ],
      });
    } else if (bodyText !== '') {
      messages.push({ role: 'user', content: bodyText });
    }
  }
  return messages;
}

/** 组装 OpenAI /chat/completions 请求体。 */
export function buildOpenAiBody(
  options: GenerateOptions,
  imageData: ReadonlyMap<string, string>,
  l2Params: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const tools = (options.tools ?? []).map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
  return {
    model: options.model,
    messages: toOpenAiMessages(options, imageData),
    stream: true,
    // 🔴 2026-09-23 显式写死 —— 此前完全依赖服务端默认值（实测缺省确实为 true）。
    //
    // 为什么不能依赖默认值：实测显式传 `{ include_usage: false }` 时 **usage 帧会整个消失**
    // （finish 帧后直接 `[DONE]`，不报错、不缺字段）。⇒ 上游哪天把缺省翻成 false，
    // `assistant/message` 的 `usage` 会**静默变空**，本插件的限流记账与
    // `llm-rate-limit` 的真实记账会一起静默失效，症状和"日志是空的"一样难查。
    // 显式写死把"默认值依赖"变成"契约"。
    stream_options: { include_usage: true },
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(options.reasoningEffort !== undefined ? { reasoning_effort: options.reasoningEffort } : {}),
    // L2（连接级默认值，按模型白名单过滤后并入）。放在最后 ⇒ 不与宿主显式传入的
    // 同名字段冲突（宿主目前没有这些字段，但保留顺序以策后向兼容）。
    ...l2Params,
  };
}

/** OpenAI usage → 宿主 TokenUsage（inputTokens 为未缓存输入，缓存读单独计）。 */
function mapUsage(usage: Record<string, unknown>): TokenUsage {
  const prompt = toNumber(usage.prompt_tokens);
  const completion = toNumber(usage.completion_tokens);
  const total = toNumber(usage.total_tokens);
  const promptDetails = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined;
  const completionDetails = isRecord(usage.completion_tokens_details) ? usage.completion_tokens_details : undefined;
  const cacheRead = promptDetails !== undefined ? toNumber(promptDetails.cached_tokens) : 0;
  const reasoning = completionDetails !== undefined ? toNumber(completionDetails.reasoning_tokens) : 0;
  return {
    inputTokens: Math.max(0, prompt - cacheRead),
    outputTokens: completion,
    totalTokens: total > 0 ? total : prompt + completion,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  };
}

/** OpenAI finish_reason → 宿主 FinishReason。 */
function mapFinishReason(reason: string): FinishReason {
  switch (reason) {
    case 'stop': return { kind: 'stop' };
    case 'tool_calls':
    case 'function_call': return { kind: 'tool-calls' };
    case 'length': return { kind: 'max-tokens' };
    case 'aborted': return { kind: 'aborted', failure: { message: 'SenseNova stream aborted', code: 'ABORTED' } };
    default: return { kind: 'stop' };
  }
}

/** 解析一行 SSE；返回解析后的数据对象，`[DONE]` 或空行/注释行返回 undefined。 */
function parseSseDataLine(line: string): unknown {
  let trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(':')) return undefined;
  if (trimmed.startsWith('data:')) trimmed = trimmed.slice(5).trim();
  if (!trimmed || trimmed === '[DONE]') return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** SSE 翻译期间的增量组装状态。 */
interface SseState {
  nextIndex: number;
  textIndex: number;
  textContent: string;
  reasoningIndex: number;
  reasoningContent: string;
  toolIndexById: Map<string, number>;
  toolIndexByProtocolIndex: Map<number, number>;
  /** 无 index 且无 id 的退化分片：name → 槽位（name 是工具边界）。 */
  toolIndexByAnonymousName: Map<string, number>;
  /** 最近一次无键续片指向的槽（无 name 续片回退目标）。 */
  lastAnonymousIndex: number;
  toolIdByIndex: Map<number, string>;
  toolNameByIndex: Map<number, string>;
  toolArgsByIndex: Map<number, string>;
  sawContent: boolean;
  pendingUsage: TokenUsage | undefined;
  usageEmitted: boolean;
  finished: boolean;
}

function createSseState(): SseState {
  return {
    nextIndex: 0,
    textIndex: -1,
    textContent: '',
    reasoningIndex: -1,
    reasoningContent: '',
    toolIndexById: new Map(),
    toolIndexByProtocolIndex: new Map(),
    toolIndexByAnonymousName: new Map(),
    lastAnonymousIndex: -1,
    toolIdByIndex: new Map(),
    toolNameByIndex: new Map(),
    toolArgsByIndex: new Map(),
    sawContent: false,
    pendingUsage: undefined,
    usageEmitted: false,
    finished: false,
  };
}

function closeText(state: SseState): StreamChunk[] {
  if (state.textIndex < 0) return [];
  const chunk: StreamChunk = {
    type: 'block-end',
    index: state.textIndex,
    block: { type: 'text', text: state.textContent },
  };
  state.textIndex = -1;
  state.textContent = '';
  return [chunk];
}

function closeReasoning(state: SseState): StreamChunk[] {
  if (state.reasoningIndex < 0) return [];
  const chunk: StreamChunk = {
    type: 'block-end',
    index: state.reasoningIndex,
    block: { type: 'reasoning', text: state.reasoningContent },
  };
  state.reasoningIndex = -1;
  state.reasoningContent = '';
  return [chunk];
}

function closeToolCalls(state: SseState): StreamChunk[] {
  const chunks: StreamChunk[] = [];
  for (const [index, args] of [...state.toolArgsByIndex.entries()]) {
    const name = state.toolNameByIndex.get(index) ?? '';
    if (name === '') continue; // name 始终未到达的残缺调用不产出 tool-call block，避免污染历史导致后续 400
    const id = state.toolIdByIndex.get(index) ?? `sensenova-tool-${index}`;
    chunks.push({
      type: 'block-end',
      index,
      block: {
        type: 'tool-call',
        id: ToolCallId(id),
        name,
        arguments: args !== '' ? args : '{}',
      },
    });
  }
  state.toolArgsByIndex.clear();
  state.toolIdByIndex.clear();
  state.toolNameByIndex.clear();
  state.toolIndexById.clear();
  state.toolIndexByProtocolIndex.clear();
  state.toolIndexByAnonymousName.clear();
  state.lastAnonymousIndex = -1;
  return chunks;
}

/** 将事件中的 usage 转成单次 usage chunk，避免 finish/trailing 重复发出。 */
function usageChunksFrom(event: unknown, state: SseState): StreamChunk[] {
  if (state.usageEmitted || !isRecord(event)) return [];
  const usageRec = isRecord(event.usage) ? event.usage : undefined;
  if (state.pendingUsage === undefined && usageRec === undefined) return [];
  const usage = state.pendingUsage ?? mapUsage(usageRec as Record<string, unknown>);
  state.pendingUsage = undefined;
  state.usageEmitted = true;
  return [{ type: 'usage', usage }];
}

/** 处理一个 OpenAI SSE 数据对象，返回对应的宿主 StreamChunk 序列。 */
function processChunkEvent(event: unknown, state: SseState): StreamChunk[] {
  if (!isRecord(event)) return [];
  const choices = event.choices;
  if (!Array.isArray(choices)) return usageChunksFrom(event, state);
  const chunks: StreamChunk[] = [];
  for (const rawChoice of choices) {
    if (state.finished) break;
    if (!isRecord(rawChoice)) continue;
    const delta = isRecord(rawChoice.delta) ? rawChoice.delta : undefined;
    const finishReasonRaw = rawChoice.finish_reason;
    const finishReason = typeof finishReasonRaw === 'string' && finishReasonRaw !== '' && finishReasonRaw !== 'null' ? finishReasonRaw : undefined;

    if (delta !== undefined) {
      const content = toString(delta.content) ?? '';
      // 6.8 系使用 reasoning，其他模型使用 reasoning_content；同一事件以前者为优先。
      const reasoning = toString(delta.reasoning_content) ?? toString(delta.reasoning) ?? '';
      const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls.filter(isRecord) : [];

      if (reasoning !== '') {
        chunks.push(...closeText(state));
        if (state.reasoningIndex < 0) {
          state.reasoningIndex = state.nextIndex;
          state.nextIndex += 1;
          chunks.push({ type: 'block-start', index: state.reasoningIndex, blockType: 'reasoning' });
        }
        state.reasoningContent += reasoning;
        chunks.push({ type: 'reasoning-delta', index: state.reasoningIndex, text: reasoning });
      }

      if (content !== '') {
        chunks.push(...closeReasoning(state));
        if (state.textIndex < 0) {
          state.textIndex = state.nextIndex;
          state.nextIndex += 1;
          chunks.push({ type: 'block-start', index: state.textIndex, blockType: 'text' });
        }
        state.textContent += content;
        state.sawContent = true;
        chunks.push({ type: 'text-delta', index: state.textIndex, text: content });
      }

      for (const tc of toolCalls) {
        const id = toString(tc.id) ?? '';
        const protocolIndex = typeof tc.index === 'number' && Number.isInteger(tc.index) ? tc.index : undefined;
        const fn = isRecord(tc.function) ? tc.function : undefined;
        const name = fn !== undefined ? (toString(fn.name) ?? '') : '';
        const argsDelta = fn !== undefined ? (toString(fn.arguments) ?? '') : '';
        // OpenAI 规范的 index 优先；非规范响应依次回退到稳定 id、匿名 name。
        let index: number | undefined;
        if (protocolIndex !== undefined) {
          index = state.toolIndexByProtocolIndex.get(protocolIndex);
        } else if (id !== '') {
          index = state.toolIndexById.get(id);
        } else if (name !== '') {
          // name 是匿名分片流的工具边界：同 name 归同槽（可能跨事件续片）。
          index = state.toolIndexByAnonymousName.get(name);
        } else {
          // 纯 arguments 续片：无 name 无法标识工具，续最近匿名槽（防御性，
          // 真实网关不会发既无 index/id 也无 name 的分片流）。
          index = state.lastAnonymousIndex >= 0 ? state.lastAnonymousIndex : undefined;
        }
        if (index === undefined) {
          chunks.push(...closeText(state), ...closeReasoning(state));
          index = state.nextIndex;
          state.nextIndex += 1;
          if (protocolIndex !== undefined) state.toolIndexByProtocolIndex.set(protocolIndex, index);
          if (id !== '') state.toolIndexById.set(id, index);
          if (name !== '' && protocolIndex === undefined && id === '') {
            state.toolIndexByAnonymousName.set(name, index);
            state.lastAnonymousIndex = index;
          }
          state.toolIdByIndex.set(index, id);
          state.toolNameByIndex.set(index, name);
          state.toolArgsByIndex.set(index, '');
          chunks.push({ type: 'block-start', index, blockType: 'tool-call' });
          state.sawContent = true;
        }
        if (id !== '') {
          state.toolIdByIndex.set(index, id);
          state.toolIndexById.set(id, index);
        }
        if (name !== '') state.toolNameByIndex.set(index, name);
        if (protocolIndex === undefined && id === '' && name !== '') {
          state.toolIndexByAnonymousName.set(name, index);
          state.lastAnonymousIndex = index;
        }
        const accumulated = (state.toolArgsByIndex.get(index) ?? '') + argsDelta;
        state.toolArgsByIndex.set(index, accumulated);
        const effectiveName = state.toolNameByIndex.get(index) ?? '';
        chunks.push({
          type: 'tool-call-delta',
          index,
          id: ToolCallId(state.toolIdByIndex.get(index) ?? `sensenova-tool-${index}`),
          ...(effectiveName !== '' ? { name: effectiveName } : {}),
          argumentsDelta: argsDelta,
        });
      }
    }

    if (finishReason !== undefined) {
      state.finished = true;
      chunks.push(...closeText(state), ...closeReasoning(state), ...closeToolCalls(state));
      chunks.push(...usageChunksFrom(event, state));
      chunks.push({ type: 'finish', reason: mapFinishReason(finishReason) });
      continue;
    }

    const usageRec = isRecord(event.usage) ? event.usage : undefined;
    if (usageRec !== undefined && state.pendingUsage === undefined) {
      state.pendingUsage = mapUsage(usageRec);
    }
  }
  return chunks;
}

/** 把 OpenAI SSE 响应体翻译为宿主 StreamChunk 序列。 */
async function* parseOpenAiSse(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  idleTimeoutMs: number,
): AsyncIterable<StreamChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const state = createSseState();
  let buffer = '';
  let finished = false;
  // 流空闲看门狗（design D4，2026-09-04 实测：思考期渠道有空事件/心跳自然重置）：
  // 每次读到事件即重置计时；距上一事件 ≥ idleTimeoutMs 无任何 chunk/事件时以
  // TimeoutError 中断挂起的 read，走 finally 释放额度并在 catch 映射可重试 TIMEOUT。
  let watchdogReject: ((error: unknown) => void) | undefined;
  let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
  const armWatchdog = () => {
    if (watchdogTimer !== undefined) clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => {
      watchdogReject?.(new DOMException(`SenseNova stream idle for ${idleTimeoutMs}ms`, 'TimeoutError'));
    }, idleTimeoutMs);
  };
  const disarmWatchdog = () => {
    if (watchdogTimer !== undefined) {
      clearTimeout(watchdogTimer);
      watchdogTimer = undefined;
    }
  };
  try {
    for (;;) {
      // read 与看门狗竞争：看门狗先触发则中断挂起的 read（消费侧背压不计入空闲）。
      const read: ReadableStreamReadResult<Uint8Array> = await new Promise((resolve, reject) => {
        watchdogReject = reject;
        reader.read().then(resolve, reject);
        armWatchdog();
      });
      disarmWatchdog();
      const { done, value } = read;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const event = parseSseDataLine(line);
        if (event === undefined) continue;
        if (finished) {
          for (const chunk of usageChunksFrom(event, state)) yield chunk;
          continue;
        }
        for (const chunk of processChunkEvent(event, state)) {
          yield chunk;
          if (chunk.type === 'finish') finished = true;
        }
      }
    }
    if (buffer.trim() !== '') {
      const event = parseSseDataLine(buffer);
      if (event !== undefined) {
        if (finished) {
          for (const chunk of usageChunksFrom(event, state)) yield chunk;
        } else {
          for (const chunk of processChunkEvent(event, state)) {
            yield chunk;
            if (chunk.type === 'finish') finished = true;
          }
        }
      }
    }
    if (!finished) {
      const trailing = [...closeText(state), ...closeReasoning(state), ...closeToolCalls(state)];
      for (const chunk of trailing) yield chunk;
      if (!state.sawContent) {
        throw new LlmError('llm-sensenova: SenseNova returned an empty response；SenseNova 返回了空响应，重试通常可恢复', 'EMPTY_RESPONSE');
      }
      if (state.pendingUsage !== undefined) yield { type: 'usage', usage: state.pendingUsage };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  } catch (error) {
    // 连接超时 signal（与 fetch 共用）在流阶段触发时，reason 为 TimeoutError：
    // 同样按可重试 TIMEOUT 收口（宿主 signal abort 保持原样透传）。
    if ((signal?.aborted && isTimeoutReason(signal.reason)) || isTimeoutReason(error)) {
      throw new LlmError(
        `llm-sensenova: SenseNova stream stalled or timed out；SenseNova 流式响应停摆或超时（空闲/首字节超时，已释放并发额度），交宿主重试层处理`,
        'TIMEOUT',
        { cause: error },
      );
    }
    if (signal?.aborted || error instanceof LlmError) throw error;
    throw new LlmError(`llm-sensenova: SenseNova stream failed: ${errorChain(error)}；SenseNova 流式响应中途失败`, 'TRANSPORT', { cause: error });
  } finally {
    disarmWatchdog();
    await reader.cancel().catch(() => void 0);
    reader.releaseLock();
  }
}

/** 判断错误文本是否为「模型不可路由」的 404 措辞。 */
function isModelNotFoundText(errText: string): boolean {
  const lower = errText.toLowerCase();
  return lower.includes('model route not found') || lower.includes('model is not found');
}

/**
 * 判断错误文本是否为 bili 网关「终端态限流」（424 bili_throttle_terminal）。
 *
 * 2026-10-31（v0.5 P0）新增。匹配** json 体里的 `bili_throttle_terminal`** 而非只看 HTTP
 * 状态码：424 也可能被上游用于其他语义（如结算/配额），误把无关 424 当限流会平白多等 30s。
 * 大小写不敏感 + 子串匹配，应对 code 字段把下划线写成驼峰之类的格式漂移。
 */
function isBiliTerminalText(errText: string): boolean {
  return errText.toLowerCase().includes('bili_throttle_terminal');
}

/** 是否为 AbortSignal.timeout / 看门狗 / 排队超时产生的 TimeoutError。 */
function isTimeoutReason(value: unknown): value is Error {
  return value instanceof Error && value.name === 'TimeoutError';
}

/**
 * 可中断 sleep（毫秒）：signal abort 时立即醒来。
 * 2026-10-23 新增，供「429 插件内等待重试」使用（避免把退避抛给宿主触发 16~18s 空转）。
 */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted === true) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 429 分类结果：配额类附带退避下限（毫秒）；非配额类下限为 undefined。 */
export interface RateLimit429Classification {
  quota: boolean;
  retryFloorMs: number | undefined;
  /**
   * 配额子类。三者的**恢复窗口长度完全不同**，因此退避策略也必须分开：
   *
   * - `'rate'` / `'rpm'` —— **请求数**限流（rpm/rps），窗口是**秒级到 1 分钟**（实测 15s 桶）。
   * - `'tpm'` —— **token 数**限流，窗口是**分钟级**（实测 60s 滑动窗口）。
   *
   * 🔴 2026-09-24 新增 `'rpm'` 并把它从 `'tpm'` 里拆出来：此前 `EndpointRPMExceeded`
   * 只靠 message 兜底（`inference exceeds tpm/rpm limit` 同时含 "tpm" 与 "rpm"，
   * 正则必然命中 tpm）⇒ **请求数限流被塞进 token 限流的 3/5/10/15/30/60/120s 档位序列**，
   * 今天实测有 37 条 RPM 记录被迫等待 **120 秒**（秒级窗口等 2 分钟纯属浪费）。
   * 更糟的是它会**推高 TPM 的探测计数** —— 两类事件互相污染，档位只升不降。
   */
  kind: 'rate' | 'rpm' | 'tpm' | 'quota_exhausted' | undefined;
}

/**
 * 429001 分级探测退避档位（毫秒）——每次宿主重试各自重新探测，等待随连续 429001
 * 次数递增，任一成功即清零、恢复后立即回到最短档 3s。
 *
 * 2026-09-16 实测修订（0916 会话日志）：原档位封顶 15s 过短。
 * pro 段实测「每成功步摊到 2.5~7.5 次 429」，且宿主 llm-retry 的 maxRetries 只有 10，
 * 按原档位（3/5/10/15 封顶）累计重试窗口仅约 33 秒，对分钟级 TPM 窗口严重不足 ——
 * 结果是 **整整 13/16 个回合因重试预算耗尽被丢弃**（turn/end reason=error），
 * 而同一会话切到 flash 后 2/2 回合全部完成。退避太短是"回合被杀"的直接原因。
 * 现延长到 3/5/10/15/30/60/120s（累计约 4 分钟），并配合 providerRetryPolicy 的
 * maxRetries 一起放宽（见 providerRetryPolicy）。
 * 官方文档将 429 统一标注为 quota_exceeded_error 且建议「指数退避重试」，未公开数值；
 * 实测 key A 30k 请求 429001、key B 同刻通过 → per-key 限速差异，短探测 + 换 key 优先。
 */
export const TPM_PROBE_BACKOFF_STEPS_MS: readonly number[] =
  [3_000, 5_000, 10_000, 15_000, 30_000, 60_000, 120_000];

/**
 * **请求数**限流（rpm/rps）的分级探测退避档位（毫秒）。
 *
 * 🔴 2026-09-24 新增。为什么不复用 {@link TPM_PROBE_BACKOFF_STEPS_MS}：
 * 两者恢复窗口差一个量级 —— 请求数桶按秒/分钟补充（实测 code 8 是 15s 桶），
 * 而 token 桶是 60s 滑动窗口。等 120s 对一个 15s 桶没有任何额外收益，
 * 只会在**每个**宿主重试周期白白多花 105 秒。
 *
 * 上限取 30s（= 2 个 15s 桶），足够跨过请求数限流的恢复窗口；
 * 若连 30s 都恢复不了，说明是更上层的账号级饱和，继续拉长等待也无意义
 * （实测依据：今天在 120s 档连续 90 分钟零成功，拉长等待与成功率无关）。
 */
export const RPM_PROBE_BACKOFF_STEPS_MS: readonly number[] =
  [3_000, 5_000, 10_000, 15_000, 30_000];

/**
 * 🔴 2026-09-27 **移除**：原「全池饱和时最多连续跳过几轮 key 轮换」常量（值 4）。
 *
 * 移除理由（实测确认，同日诊断报告见 `output/dsh-0.1.7-rc.2-plugin-adaptation-report.md`
 * 之前的根因分析）：它的判据 `atTopFloor` 把 **RPM 顶档与 TPM 顶档等价看待**，而
 * `RPM_PROBE_BACKOFF_STEPS_MS` 只有 5 档（3/5/10/15/30s）、是**秒级桶**、恢复远快于宿主
 * 重试间隔 ⇒ **纯 RPM 限流第 5 轮就进入「不换 key」状态**（实测每轮请求数
 * `[3,3,3,3,1,1,1,1,3,1,1,1]`）。再叠加「档位计数只在 2xx 时清零」⇒ 短路⇒零成功⇒
 * 计数永不清零⇒顶档判据永真，构成**正反馈死锁**，只能重启 web 解开。
 *
 * 该职能现由 `key-pool.ts` 的运行态/阻塞态双列表接管：key 进了阻塞态就不再被 agent
 * 请求选中（等价于「跳过轮换」但不会锁死），而恢复权交给**不与 agent 请求耦合**的
 * 探测调度器 —— 这正是旧机制做不到的部分。
 */

/**
 * 命名像"配额耗尽"、实为**速率限流**的 429 error.code（商汤实测）：
 * 三者挂在同一句 message `inference exceeds tpm/rpm limit` 下，账号配额充足时同样返回，
 * 属商汤 code 命名误导。必须与 8 / 429001 同等对待，否则 quotaRotation 在换到这类
 * 账户后会因"不识别"而停止轮换（死锁在单个 key 上）。
 */
const QUOTA_ALIAS_CODES: ReadonlySet<string> = new Set([
  'insufficient_quota',
  'ModelAccountTpmRateLimitExceeded',
  'quota_exceeded_error',
]);

/**
 * 🔴 2026-10-31（v0.5 P0）从 {@link QUOTA_ALIAS_CODES} 拆出的**真·配额耗尽** code。
 *
 * 为什么拆：`insufficient_quota` 在商汤有**两种截然不同的语义** —— 早期实测里它挂在
 * `inference exceeds tpm/rpm limit` 下（别名、秒级可自愈）；但 v0.5 实测在新的上游限流
 * 治理（bili 网关）下，`insufficient_quota` 独立出现时是**真额度耗尽**（分钟级到更长），
 * 与 tpm 的 3s 起步探测档**数量级不同**。v0.5 方案 §2 决定：真配额耗尽 → kind
 * `'quota_exhausted'`、冷却 ≥300s、**不参与 AIMD 组间隙**（撞上它按指数全池退避）。
 *
 * 判定次序（见 {@link classify429Body}）必须在 isRpmCode 与 message 兜底**之前**：
 * 该 code 的 message 常同时含 tpm/rpm 措辞，后两步会把它误塞进 tpm/rpm 档位。
 */
const QUOTA_EXHAUSTED_CODES: ReadonlySet<string> = new Set(['insufficient_quota']);

/**
 * 是否为**请求数**限流（rpm）的 code。
 *
 * 🔴 为什么用模式匹配而不是白名单：商汤的 code 会随版本漂移（2026-09-23 起
 * v4.1 把 429003/8 换成了 `RateLimitExceeded.Endpoint{RPM,TPM}Exceeded` 这一族命名）。
 * 白名单每漂移一次就漏一次，而这一族的命名**自带语义**（RPM/TPM 写在 code 里），
 * 按语义匹配比枚举形态更耐漂移。已实测覆盖：`RateLimitExceeded.EndpointRPMExceeded`、
 * `ModelAccountRpmRateLimitExceeded`；并确认不会误伤 `...EndpointTPMExceeded` /
 * `ModelAccountTpmRateLimitExceeded`（"Tpm" 不含子串 "rpm"）。
 */
function isRpmCode(code: unknown): boolean {
  return typeof code === 'string' && /rpm/i.test(code);
}

/** 429 响应体的形态摘要（原始 error.code + message），用于错误消息与日志诊断。 */
function rateLimitDetail(bodyText: string): string {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (!isRecord(parsed) || !isRecord(parsed.error)) return bodyText.slice(0, 80);
    const code = parsed.error.code;
    const message = parsed.error.message;
    const parts: string[] = [];
    if (code !== undefined) parts.push(`code=${String(code)}`);
    if (typeof message === 'string' && message !== '') parts.push(message.slice(0, 80));
    return parts.join(', ');
  } catch {
    return bodyText.slice(0, 80);
  }
}

/**
 * 解析 429 响应体并分类为「可轮换的限流」及其退避档位。
 *
 * 商汤 429 存在多种 error.code 形态（实测至少四种，且会随版本漂移）：
 *   - `8`                              rps/rpm exhausted（速率桶，补充 ≈1 个/14s）
 *   - `429001`                         inference tpm exhausted（TPM 60s 窗口）
 *   - `insufficient_quota`             ← 命名误导：message 同为 tpm/rpm 限流，实为速率限流
 *   - `ModelAccountTpmRateLimitExceeded` 账号级 TPM 限流
 * 历史实现只认前两种，导致后两种被判为「非配额类」→ 不触发 key 轮换、也不走分级探测。
 * 现按「code 白名单 + message 兜底 + 429 一律可轮换」三级判定：HTTP 429 本身就是限流，
 * 换 key 是唯一主动手段，未知形态一律按 TPM 类处理（kind:'tpm'，3s 起分级探测）。
 */
export function classify429Body(bodyText: string): RateLimit429Classification {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    parsed = undefined;
  }
  const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
  const code = error?.code;
  const message = typeof error?.message === 'string' ? error.message : '';
  if (code === 8 || code === '8') {
    return { quota: true, retryFloorMs: QUOTA_RATE_RETRY_FLOOR_MS, kind: 'rate' };
  }
  if (code === 429001 || code === '429001') {
    return { quota: true, retryFloorMs: TPM_PROBE_BACKOFF_STEPS_MS[0], kind: 'tpm' };
  }
  // 🔴 2026-10-31（v0.5 P0）：真·配额耗尽（见 QUOTA_EXHAUSTED_CODES）。必须在
  // isRpmCode 与 message 兜底**之前**：该 code 的 message 常同时含 tpm/rpm 措辞，
  // 后两步会把它误塞进 tpm/rpm 档位（3s 起步），而真耗尽需要分钟级的全池冷却。
  if (typeof code === 'string' && QUOTA_EXHAUSTED_CODES.has(code)) {
    return { quota: true, retryFloorMs: QUOTA_EXHAUSTED_RETRY_FLOOR_MS, kind: 'quota_exhausted' };
  }
  // 🔴 必须在 message 兜底**之前**：`inference exceeds tpm/rpm limit` 这句 message
  // 同时含 "tpm" 与 "rpm"，下面的正则必然先命中 tpm ⇒ 请求数限流会被塞进
  // token 限流的 120s 档位（2026-09-24 实测 37 条 RPM 记录被迫等 120 秒）。
  if (isRpmCode(code)) {
    return { quota: true, retryFloorMs: RPM_PROBE_BACKOFF_STEPS_MS[0], kind: 'rpm' };
  }
  if (typeof code === 'string' && QUOTA_ALIAS_CODES.has(code)) {
    return { quota: true, retryFloorMs: TPM_PROBE_BACKOFF_STEPS_MS[0], kind: 'tpm' };
  }
  // message 兜底：限流措辞（tpm/rpm/rate limit/quota）一律按 TPM 类处理。
  if (/tpm|rpm|rate.?limit|quota/i.test(message)) {
    return { quota: true, retryFloorMs: TPM_PROBE_BACKOFF_STEPS_MS[0], kind: 'tpm' };
  }
  // 保底：任何 HTTP 429 都是限流，一律可轮换（避免商汤新增 code 时轮换静默失效）。
  return { quota: true, retryFloorMs: TPM_PROBE_BACKOFF_STEPS_MS[0], kind: 'tpm' };
}

// ── 429 退避：基础值计划 + 单向上抖（W9 重构 2026-09-17，两个纯函数）────────
//
// 抽出的动因：原先这两件事耦合在 `httpError` 内部，且用
// `Math.min(base * (1 + random()*0.3), CEILING)` 一步完成 —— 当 base 接近天花板时
// 上抖会被截断，返回值退化成常量 base，**等于没抖动**，并发会话再次同时醒来。
//
// 背景（2026-09-16 实测 0916 会话日志）：宿主 `llm-retry` 对 `providerRetryAfterMs`
// 是**原样采信**、不叠加自己的 `jitterRatio`（`packages/llm/llm-retry/src/index.ts:234`）
// —— 只要这里返回常量，所有并发会话就会在同一毫秒一起醒来（惊群），0916 实测
// 8 个 subagent 同时重试使 code=8（rpm exhausted）反复触发。
// 因此对自己算出的探测档加**单向上抖**（base ~ 1.3×base）：单向而非双向，是为了
// 保证不低于 base —— 退避下限（15s 桶补充周期、TPM 探测档）本身是"最早可以重试的
// 时刻"，抖动只能往后推迟，不能提前。

/** 上抖幅度比例（base 的 0~30%）。 */
const RETRY429_JITTER_RATIO = 0.3;

/**
 * 撞 429 后「插件内原地等待重试」的**按模型默认等待**（毫秒）。
 *
 * 2026-10-31 用户要求统一下调到 5s：官方已对「80 key 直轮」限流收紧，
 * 长等待（15s/10s）在限流窗口内只会白占并发槽位；5s 足够让 rps/rpm 桶
 * 走完一个最小恢复窗口，又不会把单次请求的墙钟时间拖长。
 *
 * 覆盖顺序：connection.connectRetry.modelWaitMs[model] > connectRetry.waitMs > 本表 > 5000
 */
const MODEL_CONNECT_RETRY_WAIT_MS: Readonly<Record<string, number>> = Object.freeze({
  'deepseek-flash': 5_000,
  'deepseek-v4-flash': 5_000,
});
/** 未命中模型表时的兜底等待（毫秒）。 */
const DEFAULT_CONNECT_RETRY_WAIT_MS = 5_000;

/**
 * 429 退避的「基础值」计划（纯函数）。
 *
 * 只回答"该等多久"，不回答"要不要随机化"——后者交给 {@link applyUpwardJitter}。
 */
export interface Retry429Plan {
  /** 未抖动的基础等待（毫秒）。 */
  baseMs: number;
  /** 网关给出了明确且不小于我方下限的 Retry-After ⇒ 尊重服务端指令，不加抖动。 */
  respectHeader: boolean;
}

/**
 * 由 429 分类结果、动态下限与 Retry-After 头算出基础等待。
 *
 * @param classified - {@link classify429Body} 的静态分类（提供静态 floor）
 * @param dynamicFloorMs - stream 层算好的配额类动态下限（429001 分级探测档），优先于静态 floor
 * @param headerMs - 网关 Retry-After（毫秒）
 * @returns 计划；无任何可用依据时 undefined（交由宿主自己的指数退避）
 */
export function plan429RetryAfterMs(
  classified: RateLimit429Classification,
  dynamicFloorMs: number | undefined,
  headerMs: number | undefined,
): Retry429Plan | undefined {
  const floorMs = dynamicFloorMs ?? classified.retryFloorMs;
  // 非正数的 Retry-After 视为无效头：实测有网关返回 0 表示"立即重试"，
  // 照单采信它等于不等待（立刻再撞一次 429）。
  const header = headerMs !== undefined && headerMs > 0 ? headerMs : undefined;
  if (floorMs !== undefined) {
    // 网关值 >= 我方下限 → 采信网关；小于下限 → 用下限（下限是"最早可重试时刻"，不能被压低）。
    const respectHeader = header !== undefined && header >= floorMs;
    return { baseMs: Math.max(floorMs, header ?? 0), respectHeader };
  }
  // 无分类下限：仅当裸头不超过 CAP 才采信（过大疑似异常值，宁可交给上层指数退避）。
  if (header !== undefined && header <= PROVIDER_RETRY_AFTER_CAP_MS) {
    return { baseMs: header, respectHeader: true };
  }
  return undefined;
}

/**
 * 给基础等待加**单向上抖**，并保证结果不越过天花板（纯函数，`random` 注入以便测试）。
 *
 * 🔴 不变量（两条都必须成立，见同名单测）：
 *   1. `applyUpwardJitter(b, c, r) >= min(b, c)` —— 只向后推迟，绝不提前；
 *   2. `applyUpwardJitter(b, c, r) <= c`         —— 绝不越过天花板。
 *
 * 第 2 条尤其不可放松：`ceilingMs` 是防悬崖不变量的上界，越过它会让宿主因
 * `providerRetryAfterMs > policy.maxDelayMs` **直接放弃重试**（回合立即失败，
 * 见 W1 的 `QUOTA_RETRY_AFTER_CEILING_MS` 注释）。所以当上抖空间不足时，
 * 退让方向必须是"往小抖"，**而不是抬高天花板**。
 */
export function applyUpwardJitter(baseMs: number, ceilingMs: number, random: () => number): number {
  const headroom = ceilingMs - baseMs;
  if (headroom <= 0) return ceilingMs; // 已封顶：无处可抖，且绝不能越过天花板
  const jitterSpan = Math.round(baseMs * RETRY429_JITTER_RATIO);
  const width = jitterSpan <= headroom ? jitterSpan : headroom;
  return baseMs + Math.round(random() * width);
}

/** 把预流 HTTP 失败映射为稳定 LlmError。
 * dynamicFloorMs：stream 层算好的配额类动态退避下限（429001 分级探测），
 * 覆盖 classify429Body 返回的静态 floor；undefined 时用静态 floor。 */
function httpError(status: number, errText: string, retryAfterMs: number | undefined, dynamicFloorMs?: number): LlmError {
  if (status === 401) {
    return new LlmError(
      'llm-sensenova: SenseNova API error 401 — the API key is missing or invalid；SenseNova API 返回 401：密钥缺失或无效',
      'INVALID_CREDENTIAL',
      { status: 401 },
    );
  }
  if (status === 404 && isModelNotFoundText(errText)) {
    return new LlmError(
      'llm-sensenova: SenseNova model is not routable — the model id is no longer served；SenseNova 模型不可路由：该模型 id 已下线',
      failureCode(MODEL_NOT_FOUND_CODE),
      { status: 404 },
    );
  }
  // 🔴 2026-10-31（v0.5 P0）：bili 网关「终端态限流」特判。见 BILI_TERMINAL_RETRY_FLOOR_MS
  // 的注释：上游连续 5+ 次限流后 bili 停止放大并熔断，换 key 无用，只能等探针周期（≤30s）
  // 过后重新尝试。按 RATE_LIMIT + providerRetryAfterMs≈30s 交宿主重试层自动退避重试，
  // 对齐探针一轮，避免秒级空转刷出更多 424。凡 424 且体带 `bili_throttle_terminal` 即命中。
  if (status === 424 && isBiliTerminalText(errText)) {
    const plan = plan429RetryAfterMs(
      { quota: true, retryFloorMs: BILI_TERMINAL_RETRY_FLOOR_MS, kind: 'rate' },
      undefined,
      retryAfterMs,
    );
    const providerRetryAfterMs =
      plan !== undefined
        ? (plan.respectHeader
            ? Math.min(plan.baseMs, QUOTA_RETRY_AFTER_CEILING_MS)
            : applyUpwardJitter(plan.baseMs, QUOTA_RETRY_AFTER_CEILING_MS, Math.random))
        : undefined;
    const detail = rateLimitDetail(errText);
    return new LlmError(
      `llm-sensenova: SenseNova API error 424 — bili terminal rate limit (${detail})；SenseNova API 返回 424：上游连续限流已熔断（bili_throttle_terminal），等待探针周期后重试`,
      'RATE_LIMIT',
      {
        status: 424,
        ...(providerRetryAfterMs !== undefined ? { providerRetryAfterMs } : {}),
      },
    );
  }
  if (status === 429) {
    // SenseNova 429 分类（见 classify429Body）：code 8（速率桶）/ 429001（TPM）/
    // insufficient_quota 等别名 code / message 兜底 / 未知形态一律按可轮换限流。
    // 退避下限 providerRetryAfterMs：429001 用 stream 层分级探测档（3/5/10/15/30/60/120s，
    // 成功清零），code 8 用静态 floor（15s≈一个桶补充周期）；Retry-After 更大时优先，
    // 整体封顶 300s。
    //
    // 单向上抖的完整理由（惊群、为什么只向后推迟、为什么不越天花板）见上方
    // plan429RetryAfterMs / applyUpwardJitter 的模块注释。
    const classified = classify429Body(errText);
    const plan = plan429RetryAfterMs(classified, dynamicFloorMs, retryAfterMs);
    let providerRetryAfterMs: number | undefined;
    if (plan !== undefined) {
      providerRetryAfterMs = plan.respectHeader
        // 尊重网关指令时也要夹天花板：网关可能给出远大于天花板的等待，
        // 直接照搬会让宿主因 `pra > policy.maxDelayMs` 放弃整个重试
        // ⇒ 宁可截断，也要留在安全区内（防悬崖优先于"完全听网关"）。
        ? Math.min(plan.baseMs, QUOTA_RETRY_AFTER_CEILING_MS)
        : applyUpwardJitter(plan.baseMs, QUOTA_RETRY_AFTER_CEILING_MS, Math.random);
    }
    // 保留原始 error.code / message 作为诊断摘要：此前统一文案会丢弃形态信息，
    // 使日志/UI 无法区分 429001 与 insufficient_quota（后者命名像"配额耗尽"，
    // 实为速率限流，曾导致误判"配额超出"）。
    const detail = rateLimitDetail(errText);
    return new LlmError(`llm-sensenova: SenseNova API error 429 — rate limited (${detail})；SenseNova API 返回 429：请求被限流（${detail}）`, 'RATE_LIMIT', {
      status: 429,
      ...(providerRetryAfterMs !== undefined ? { providerRetryAfterMs } : {}),
    });
  }
  return new LlmError(`llm-sensenova: SenseNova API error ${status}: ${errText.slice(0, 500)}`, failureCode('PROVIDER_HTTP_ERROR'), { status });
}

/** SenseNova（OpenAI 兼容）适配器。 */
export class SensenovaAdapter extends LlmAdapter {
  private readonly deps: SensenovaAdapterDeps;
  private readonly fetchImpl: typeof fetch;
  private readonly gate: KeyedConcurrencyGate;
  private catalog: CatalogEntry[] = [];
  /** 进程内失败缓存：运行时返回 MODEL_NOT_FOUND 的模型 id，直到适配器生命周期结束。 */
  private readonly failedModels = new Set<string>();
  /**
   * 配额类 429 粘住 key（design D5，仅 quotaRotation 开启时读写）：
   * 有 sessionId 的请求按会话分桶（同一会话后续请求粘住切换后的 key）；
   * 无 sessionId 的请求共享进程级桶（undefined 键）——宿主 GenerateOptions
   * 仅提供 sessionId 这一会话标识，粘性粒度即「会话（无标识时为进程）」，
   * 与 spec「同一会话后续请求继续使用新 key」对齐。条目仅存内存，随适配器
   * 生命周期结束。
   */
  private readonly quotaStickyKeys = new Map<string | undefined, string>();
  /**
   * 429001 连续命中计数（per-session，分级探测用）：决定本次请求的探测档位
   * TPM_PROBE_BACKOFF_STEPS_MS[count]。
   *
   * 推进单位 = **一次 stream() 调用**（= 一次宿主重试周期），见 stream() 内的
   * 「W3」注释：档位快照在入口取一次，轮换出的新 key 复用同一档，整轮结束才 +1；
   * 仅请求真正成功（拿到 2xx）时清零。仅内存，随适配器生命周期。
   */
  private readonly tpmHitCounts = new Map<string | undefined, number>();
  /**
   * 请求数限流（rpm）的连续命中计数，**与 {@link tpmHitCounts} 完全隔离**。
   *
   * 🔴 2026-09-24 新增。不隔离的后果有两个，都是实测抓到的：
   *   1. RPM 事件推高 TPM 档位 —— 两类限流的恢复窗口差一个量级（秒级 vs 分钟级），
   *      混在一个计数里会让 token 限流凭空少探测好几轮；
   *   2. RPM 自己吃到 TPM 的 120s 档 —— 今天 37 条 RPM 记录被迫等 120 秒。
   * 推进/清零规则与 tpmHitCounts 完全一致（每轮 +1、2xx 清零）。
   */
  private readonly rpmHitCounts = new Map<string | undefined, number>();
  /**
   * 🔴 2026-09-27 **移除**：原「全池饱和标记」`quotaSaturated: Map<string|undefined, number>`。
   *
   * 它记录「本会话已连续跳过几轮 key 轮换」，与同时被移除的 `SATURATION_SKIP_ROUNDS`
   * 常量、`atTopFloor`/`saturated` 判定、`rotationAllowed` 守卫一起构成旧短路机制。
   *
   * 移除原因见 `SATURATION_SKIP_ROUNDS` 处的说明（RPM 分支误判 + 计数永不清零 ⇒ 死锁）。
   * 其职能现由 `key-pool.ts` 的双列表接管，适配器只负责通过 `deps.reportRateLimit` /
   * `deps.reportSuccess` 上报分类结果，不再自己维护任何池状态。
   */

  constructor(deps: SensenovaAdapterDeps) {
    super();
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.gate = deps.concurrencyGate ?? new KeyedConcurrencyGate();
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'SenseNova' };
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    // 2026-09-17（W1）：策略改为配置化。
    //
    // 值来自 `llm-sensenova.retryPolicy`（`index.ts` 的 `resolveAdapterOptions`
    // 经 `resolveRetryPolicy()` 解析后放进 connection）。宿主**在 registerAdapter
    // 时捕获**本返回值，此后每请求不再读 ⇒ 改配置必须触发
    // `registration.replace()`（见 `index.ts` 的 `ensureRegistrationFacts`）。
    //
    // 缺省回落到 `FALLBACK_RETRY_POLICY`，其取值与改造前的硬编码完全等价
    // （normal / maxRetries=24 / maxDelayMs=300000），因此未配置的用户行为不变。
    //
    // 📌 调参入口：设置 → SenseNova → 高级选项 → 重试策略。改完保存即生效
    // （onChange → replace），**不需要重建 lib 或重启 web**——这正是 W1 的目的。
    return this.deps.options().retryPolicy ?? FALLBACK_RETRY_POLICY;
  }

  /**
   * 宿主 0.4.0 起会向 adapter 询问每请求图片目标（CUA 截图等宿主侧图片准备直接调用
   * `llm.imageRequestTarget()`）。此前只有插件自己的 `createResolveImage` 用
   * `requestImageTarget`，宿主调用方拿到的是 LlmAdapter 默认实现（原尺寸/原字节，
   * 不走插件 2048² 像素上限与 1MB 字节预算）。覆盖后两条路径产出同一份目标。
   */
  override imageRequestTarget(
    _provider: string,
    _model: string,
    image: ImageAttachmentRef,
  ): ImageRequestTarget {
    const target = requestImageTarget(image);
    return {
      width: target.width,
      height: target.height,
      maxImageBytes: target.maxImageBytes,
      imageTargetBytes: target.imageTargetBytes,
    };
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const connection = this.deps.options();
    let apiKey: string;
    try {
      apiKey = await this.deps.resolveApiKey(connection);
    } catch {
      return [];
    }
    const response = await this.fetchImpl(`${connection.apiBase}/models`, {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...attributionHeaders(),
      },
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
    });
    if (response.status === 401) {
      throw new LlmError('llm-sensenova: SenseNova API rejected the API key (401)', 'INVALID_CREDENTIAL', { status: 401 });
    }
    if (!response.ok) {
      throw new LlmError(`llm-sensenova: models endpoint returned HTTP ${response.status}`, failureCode('PROVIDER_HTTP_ERROR'), { status: response.status });
    }
    const parsed: unknown = await response.json();
    // 以新快照原子替换缓存（保留失败标记），避免 listModels 新目录与 resolveModel 旧能力不一致。
    const models = parseCatalog(parsed, this.failedModels, connection.modelSelection ?? EMPTY_MODEL_SELECTION);
    this.catalog = models;
    return models.map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      inputModalities: model.inputModalities,
    }));
  }

  override async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const entry = this.catalog.find((m) => m.id === model);
    // 🔴 静态表优先、目录只作兜底（2026-09-23 改）—— 与视觉白名单同一策略。
    //
    // 三条实测理由：
    //   ① 目录 `max_output_length` 8/9 是 65536 占位值，会把 v4.1 的 131072 与
    //      kimi 的 128K 都压成一半 ⇒ 走 `MODEL_MAX_OUTPUT_OVERRIDES` 硬覆盖。
    //   ② `resolveModel` **不主动拉目录**（只有 `listModels` 会），首次打开模型选择器
    //      时 entry 恒为 undefined ⇒ 档位/预算/上下文会**整个掉空**；若此刻有调用方
    //      指定了 effort，宿主会在**发出前**抛 `UNSUPPORTED_REASONING_EFFORT`
    //      （报错指向"模型不支持"，与真实原因无关，极难归因）⇒ 走静态表。
    //   ③ 目录 `input_modalities` 对 v4.1 / kimi-k3 长期只报 `["text"]`，热目录也不修正
    //      ⇒ 由 `DOCUMENTED_VISION_MODELS` 在 `inputModalitiesFrom` 内补 image。
    //
    // 上下文窗口的顺序**相反**（目录优先）：实测目录的 `context_length` 是正确的
    // （lite 262144 / 其余 1M），静态表只用于冷目录兜底。
    // ⚠️ reasoning 的兜底条件必须是「**entry 整个缺失**」，而不是「entry.reasoning 为
    // undefined」：后者可能是目录**明确排除**了 reasoning（`supported_features` 里没有它），
    // 此时回落静态表等于无视目录的明确表态。单测「目录明确排除 reasoning 才隐藏档位」
    // 抓的正是这个错误。
    const reasoning = entry !== undefined ? entry.reasoning : reasoningInfoFrom({}, model);
    const contextWindow = entry?.contextWindow ?? MODEL_CONTEXT_OVERRIDES.get(model) ?? DEFAULT_CONTEXT_WINDOW;
    const maxOutput = MODEL_MAX_OUTPUT_OVERRIDES.get(model) ?? entry?.maxOutputTokens;
    return {
      provider,
      id: model,
      name: displayNameFor(model),
      inputModalities: entry?.inputModalities ?? inputModalitiesFrom({}, model),
      context: { contextWindow },
      ...(maxOutput !== undefined ? { defaultMaxTokens: maxOutput } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
    };
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const connection = this.deps.options();
    // 视觉模型：先把历史里的图片解析成 Base64 Data-URL（kimi-k3 只接受这种形式）。
    const imageData = await prepareImageDataUrls(options.messages, this.deps.resolveImage, options.signal);
    // L2 连接级默认值：按**本次请求的模型**过滤白名单后并入请求体。
    // 每请求重算（读 `deps.options()`）⇒ 改了配置即刻生效，无需 replace。
    const l2Params = l2ParamsFor(options.model, connection.requestParams ?? {});
    const body = JSON.stringify(buildOpenAiBody(options, imageData, l2Params));
    const tried = new Set<string>();
    // 未配置并发上限时归一化为 1（与 `KeyedConcurrencyGate.acquire` 的归一化一致）；
    // 否则下方 `Math.max(groupInfo.capacity, undefined)` 会得到 NaN，组容量静默退化成 1。
    const limit = normalizeConcurrencyLimit(connection.concurrency);
    // 三段超时（design D4/D6，2026-09-04 实测）：生产用常量，测试可注入小值。
    const connectMs = this.deps.timeouts?.connectMs ?? CONNECT_TIMEOUT_MS;
    const streamIdleMs = this.deps.timeouts?.streamIdleMs ?? STREAM_IDLE_TIMEOUT_MS;
    // 测试注入优先；生产走连接事实（settings 的 queueTimeoutMs，缺省 60s）。
    const queueMs = this.deps.timeouts?.queueMs ?? connection.queueMs;
    const quotaRotation = connection.quotaRotation === true;
    // 粘性起点（design D5）：开关开启时把「该会话粘住的 key」作为**偏好**交给池校验，
    // 而不是直接拿来用 —— 池只在它仍处于运行态时才采纳；若它已被踢入阻塞态或被 401
    // 移除，池会自动落到运行态的正确一把。
    //
    // 🔴 2026-09-27 修正：旧写法 `stickyKey ?? await resolveApiKey(connection)` 会把已失效
    // 的粘性 key 直接用于请求，是「粘性退化成死锁」的残留路径。
    // 开关关闭时不读写指针，行为与现状完全一致。
    const stickyKey = quotaRotation ? this.quotaStickyKeys.get(options.sessionId) : undefined;
    let apiKey = await this.deps.resolveApiKey(
      connection,
      stickyKey !== undefined ? { preferredKey: stickyKey } : undefined,
    );
    // v0.5 P1：组粒度调度（单位请求组）。一次 stream() 调用读一次 thunk ——
    // 配置变更在下次请求生效（与 errorLog 同一约定）。
    const groupPool = this.deps.groupPool?.();
    const groupGap = this.deps.groupGap?.();
    // 🔴 v0.5 P1（acquire_fail_fast 思想）：**全池冷却时 fail-fast** ——
    // 所有组都在退避 ⇒ 任何 key 现在打出去都必然 429，不值得抢 gate 额度或发出请求。
    // 直接按 RATE_LIMIT + providerRetryAfterMs=failFastMs 抛回宿主重试层自动退避，
    // 对齐组退避首档的量级（默认 8s < 90s），避免「撞 429 → 组退避 → 再撞」的循环。
    if (groupPool !== undefined) {
      const entryInfo = groupPool.watchKey(apiKey);
      if (entryInfo !== undefined && entryInfo.allCooled) {
        const failFastMs = groupPool.config.failFastMs;
        throw new LlmError(
          `llm-sensenova: key pool is fully cooled (all ${groupPool.size} groups backing off); refusing request until a group recovers；全池组冷却，拒绝请求，约 ${failFastMs}ms 后再试`,
          'RATE_LIMIT',
          { status: 429, providerRetryAfterMs: failFastMs },
        );
      }
    }
    // ── 固定间隔调度：预检 + 开始计时（2026-11-01）─────────────────────────
    //
    // 预检：所有组都还在「组间定时」窗口内时，任何 key 打出去都只是白撞一次 429，
    // 不如直接把「最早可用的那一组还剩多久」当 pra 交给宿主。
    // 计时：本组本轮第一次发请求前记录起点，供 groupGapMs 的「补时」计算。
    {
      const schedPre = groupPool?.config;
      if (schedPre?.mode === 'fixed' && groupPool !== undefined) {
        const preGroup = groupPool.watchKey(apiKey)?.groupIndex;
        if (preGroup !== undefined) {
          const waitMs = groupPool.earliestAvailableIn();
          if (waitMs > 0) {
            const pra = Math.max(1_000, Math.min(waitMs, QUOTA_RETRY_AFTER_CEILING_MS));
            // 🔴 2026-11-01：这条「被组定时挡住」必须落日志 —— 它是调 groupGapMs 的
            // 唯一直接依据。`code: 'pacing_window'` 刻意不是真实上游 code，
            // 便于在统计里把它们与真正的 429 分开：它们**根本没有发出请求**。
            this.deps.errorLog?.()?.record({
              ts: new Date().toISOString(),
              model: options.model,
              status: 429,
              code: 'pacing_window',
              kind: 'rate',
              quota: true,
              message: `all ${groupPool.size} groups inside pacing window; next usable in ${pra}ms`,
              phase: 'pacing',
              result: 'error',
              latencyMs: 0,
              providerRetryAfterMs: pra,
              rotated: false,
              attempt: 0,
              groupIndex: preGroup,
              schedMode: 'fixed',
              schedKeyGapMs: schedPre.keyGapMs,
              schedGroupGapMs: schedPre.groupGapMs,
              schedWaitMs: pra,
              schedStep: 0,
              account: fingerprint(apiKey),
              session: fingerprint(options.sessionId),
            });
            throw new LlmError(
              `llm-sensenova: all ${groupPool.size} groups are inside their pacing window; next usable in ${pra}ms；全部组都还在组间定时窗口内，约 ${pra}ms 后可用`,
              'RATE_LIMIT',
              { status: 429, providerRetryAfterMs: pra },
            );
          }
          groupPool.beginGroup(preGroup);
        }
      }
    }
    let response: Response | undefined;
    // 当前 attempt 持有的并发额度；成功进入流式阶段后保持到 finally 释放。
    let release: Release | undefined;
    // 各 attempt 的连接超时清理（清计时器 + 摘除宿主 abort 转发 listener），finally 统一执行。
    const connectCleanups: Array<() => void> = [];

    // W3（2026-09-17）：429001 探测档位的推进单位 = **一次 stream() 调用**（= 一次宿主
    // 重试周期），而不是内部 attempt。原先的读/递增写在 attempt 循环里，配额轮换的
    // `continue` 会让同一次调用内反复递增 —— 3 账号时一次宿主重试最多吃掉 3 档，
    // 7 档只够约 2.3 次重试，之后长期停在 120s 平台期（maxRetries 的预算被浪费在
    // 没有区分度的区间里）。现在在入口取一份档位快照：循环内所有 internal attempt
    // （含轮换出的新 key）共用同一档，整轮失败才在 finally 里 +1。
    const probeKey = options.sessionId;
    const entryHits = this.tpmHitCounts.get(probeKey) ?? 0;
    const entryProbeFloorMs =
      TPM_PROBE_BACKOFF_STEPS_MS[Math.min(entryHits, TPM_PROBE_BACKOFF_STEPS_MS.length - 1)];
    // RPM 档位快照：与 TPM **各自独立**（见 rpmHitCounts 注释，2026-09-24）。
    const entryRpmHits = this.rpmHitCounts.get(probeKey) ?? 0;
    const entryRpmFloorMs =
      RPM_PROBE_BACKOFF_STEPS_MS[Math.min(entryRpmHits, RPM_PROBE_BACKOFF_STEPS_MS.length - 1)];
    let probeHitThisCall = false;
    let rpmHitThisCall = false;
    // 拿到 2xx 时循环内已清零计数；用该标志阻止 finally 再把它加回去。
    let probeResetBySuccess = false;
    // 🔴 2026-09-27：原「全池饱和」判定（`atTopFloor` / `saturateSkips` / `saturated`）
    // 已随 `quotaSaturated` 字段一起移除。它曾在此处决定 `rotationAllowed`，从而在
    // 判定池子打满时**主动跳过整个 key 轮换**。移除后轮换不再被任何全局标志抑制：
    // 「哪些 key 不该再试」改由 `key-pool.ts` 的运行态列表表达（进了阻塞态就不再被
    // agent 请求选中），而该状态可被探测主动解除 —— 不再有「一短路就出不来」的死锁。
    // W4：本轮内第几个 internal attempt（1 起，用于限流事件记录）。
    let attemptIndex = 0;
    // 2026-10-23（方案2）：本请求内「429 内部等待重试」次数（独立于轮换，continue 不清零）。
    let internalRetries = 0;
    // ── 固定间隔调度的日志埋点（2026-11-01）──────────────────────────────────
    // 这两个值只用于写运行日志，不参与任何决策：
    //   schedWaitMs   本次 attempt 前真的睡了多久（每次 attempt 头部重置）
    //   schedStep     本组内第几把 key（1 起；换组归 1）
    // 之所以要在 adapter 里维护而不是从 group-pool 反查：组池不知道「本次请求
    // 已经试过同组哪几把」，那是本次 stream() 的局部事实。
    let schedWaitMs = 0;
    let schedStep = 0;
    let schedLastGroup: number | undefined;
    // 组循环轮次（2026-11-02）：1 = 第一轮（4 组各 4 把），全败后等窗口进第 2 轮；
    // 第 2 轮再全败才抛宿主。抛出后宿主重试会重新进 stream()，轮次自然归 1。
    let schedRound = 1;
    /** 组装调度诊断字段；无组调度时返回空对象（旧日志格式保持不变）。 */
    const schedTrace = (): Partial<SenseNovaRateLimitEvent> => {
      const cfg = groupPool?.config;
      if (cfg === undefined) return {};
      const fields: Partial<SenseNovaRateLimitEvent> = { schedMode: cfg.mode };
      if (cfg.mode === 'fixed') {
        fields.schedKeyGapMs = cfg.keyGapMs;
        fields.schedGroupGapMs = cfg.groupGapMs;
        fields.schedWaitMs = schedWaitMs;
        fields.schedStep = schedStep;
        fields.schedRound = schedRound;
      }
      return fields;
    };

    try {
      for (let rotations = 0; ; ) {
        attemptIndex += 1;
        tried.add(apiKey);
        // v0.5 P0：运行日志的 phase 归一。本轮 attempt 是哪种性质——
        //   rotate   换 key 后重试（rotations 已递增）
        //   retry    插件内原地等待后重试（internalRetries 已递增）
        //   request  首次请求
        // 两计数可能同时非零（先等再换），优先级 rotate > retry > request。
        const attemptPhase = rotations > 0 ? 'rotate' : internalRetries > 0 ? 'retry' : 'request';
        // v0.5 P0：单次上游往返耗时（毫秒，建连→响应头）。
        const attemptStart = Date.now();
        // v0.5 P1：组粒度并发闸（**每轮 attempt 重算** —— apiKey 随轮换变化，
        // 组归属随之变化）。有组 ⇒ gate 键升级为「组键」，同组请求共享一份
        // 「组容量（=组内 key 数=账户数）」额度，超出进组队列；无组（scheduling
        // 未配置）⇒ 回落 P0 行为：gate 键=apiKey、limit=每 key 并发。
        const groupInfo = groupPool !== undefined ? groupPool.watchKey(apiKey) : undefined;
        // 固定间隔模式：本组第一次被本次请求使用 ⇒ 记下占用起点（beginGroup 幂等）。
        //
        // 🔴 2026-11-03 修复：初始 key 来自 `resolveApiKey → groupPool.pickStart`，那条路径
        // 不会调 beginGroup；于是 `finishGroup` 遇到 usedStartedAt=0 直接早退 —— 请求的
        // **第一个组**永远拿不到 groupGapMs 的占用窗口，换组节奏比设定快，表现为
        // 「组间定时偶发不生效 / 顺序没按规则走」。
        if (groupInfo !== undefined && groupPool?.config.mode === 'fixed') {
          groupPool.beginGroup(groupInfo.groupIndex);
        }
        // 日志埋点：本次 attempt 前没有等待（等待发生在 429 分支里，那里会写回）。
        schedWaitMs = 0;
        // 日志埋点：组内第几把。同组继续 +1；换组（或首次）归 1。
        if (groupInfo !== undefined) {
          schedStep = groupInfo.groupIndex === schedLastGroup ? schedStep + 1 : 1;
          schedLastGroup = groupInfo.groupIndex;
        } else {
          schedStep = 0;
          schedLastGroup = undefined;
        }
        const gateKey = groupInfo !== undefined ? groupGateKey(groupInfo.groupIndex) : apiKey;
        // 组容量 = 组内 key 数（每账户一把 ⇒ 账户数 A）；与旧「每 key 并发」取较大者，
  // 保证单账户 + concurrency>1 的既有配置不被组模型强行串行（行为向后兼容）。
  const gateLimit = groupInfo !== undefined ? Math.max(groupInfo.capacity, limit) : limit;
        // 按本次 attempt 实际使用的 key 获取并发额度；排队期间中止会在此 reject
        // （不占额度），排队超时以 TimeoutError reject（同样不占额度），统一映射
        // 可重试 TIMEOUT 交宿主重试层（design D4）。await 抛出时 release 保持
        // undefined，finally 不误放他人额度。
        try {
          release = await this.gate.acquire(gateKey, gateLimit, options.signal, queueMs);
        } catch (error) {
          if (!isTimeoutReason(error)) throw error;
          throw new LlmError(
            `llm-sensenova: request queued behind the per-key concurrency limit for over ${queueMs ?? DEFAULT_QUEUE_TIMEOUT_MS}ms；SenseNova 请求排队超时（未占用并发额度），交宿主重试层退避后重试`,
            'TIMEOUT',
            { cause: error },
          );
        }
        let attempt: Response;
        try {
          // 连接/首字节超时（design D4，2026-09-04 实测传输挂起 ≈1/5 且无 RST）：
          // 自管 AbortController + setTimeout，响应头到达即清除计时器——超时只约束
          // 建连/首包阶段（不可用 AbortSignal.timeout：undici 下它会在整个 body
          // 读取阶段持续生效，超过 connectMs 的健康长流会被误杀）。控制器全程转发
          // 宿主 abort，body 阶段的中止语义与直传宿主 signal 等价。
          const connectController = new AbortController();
          const connectTimer = setTimeout(() => {
            connectController.abort(new DOMException('connect timed out', 'TimeoutError'));
          }, connectMs);
          const onHostAbort = () => connectController.abort(options.signal?.reason);
          if (options.signal !== undefined) {
            if (options.signal.aborted) connectController.abort(options.signal.reason);
            else options.signal.addEventListener('abort', onHostAbort, { once: true });
          }
          connectCleanups.push(() => {
            clearTimeout(connectTimer);
            options.signal?.removeEventListener('abort', onHostAbort);
          });
          // 实时闪灯（2026-11-03）：请求即将发出 ⇒ 该 key 亮绿（与真实发包同一时刻）。
          this.deps.onKeyEvent?.({ key: apiKey, kind: 'start' });
          attempt = await this.fetchImpl(`${connection.apiBase}/chat/completions`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${apiKey}`,
              ...attributionHeaders(),
            },
            body,
            signal: connectController.signal,
          });
          // 响应头已到达：连接超时使命完成（finally 里的 clearTimeout 为幂等兜底）。
          clearTimeout(connectTimer);
        } catch (error) {
          release();
          release = undefined;
          if (options.signal?.aborted) throw error;
          if (isTimeoutReason(error)) {
            throw new LlmError(
              `llm-sensenova: request to ${connection.apiBase} timed out after ${connectMs}ms；SenseNova 请求建连或首包超时（已释放并发额度），交宿主重试层处理`,
              'TIMEOUT',
              { cause: error },
            );
          }
          throw new LlmError(`llm-sensenova: request to ${connection.apiBase} failed: ${errorChain(error)}；连接 SenseNova API 失败，通常是网络或代理问题`, 'TRANSPORT', { cause: error });
        }
        if (attempt.ok) {
          response = attempt;
          // 请求成功：分级探测计数归零（下次再限流从最短档 3s 重新探测）。
          // TPM / RPM 两套计数在成功时清零 —— 成功是唯一的「本会话档位已恢复」证据。
          this.tpmHitCounts.delete(options.sessionId);
          this.rpmHitCounts.delete(options.sessionId);
          // 池侧同样以成功为「已恢复」的最强证据：清零该 key 的连续命中计数；
          // 若它正处于阻塞态（被本轮借用后打成功）⇒ 立即挂回运行态末尾。
          this.deps.reportSuccess?.(apiKey);
          // v0.5 P1：组侧同样以成功为恢复证据 —— 清本组退避/命中计数 + 该账户在
          // 其他组的联动冷却标记；AIMD 控制器据此衰减组间隙（8s 窗口内至多一次）。
          groupPool?.onSuccess(apiKey);
          groupGap?.recordSuccess();
          // 固定间隔调度：成功也要结束本轮并补时（用户明确要求「成功也切组」）。
          // 这一步让「本组在 groupGapMs 内不再被选中」，从而把机会让给下一组。
          {
            const schedOnSuccess = groupPool?.config;
            if (schedOnSuccess?.mode === 'fixed') {
              const okGroup = groupPool?.watchKey(apiKey)?.groupIndex;
              if (okGroup !== undefined) groupPool?.finishGroup(okGroup, schedOnSuccess.groupGapMs);
            }
          }
          probeResetBySuccess = true;
          // v0.5 P0：请求成功也记一条运行日志（phase=attemptPhase, result=ok,
          // latencyMs=attempt 往返耗时）。「全记」是测试阶段的采样口径（E=全记），
          // 面板默认聚焦限流/异常来过滤成功洪峰。
          this.deps.errorLog?.()?.record({
            ts: new Date().toISOString(),
            model: options.model,
            status: 200,
            code: '',
            kind: '',
            quota: false,
            message: '',
            phase: attemptPhase,
            result: 'ok',
            latencyMs: Date.now() - attemptStart,
            rotated: rotations > 0,
            attempt: attemptIndex,
            ...(groupInfo !== undefined ? { groupIndex: groupInfo.groupIndex } : {}),
            // 2026-11-01：调度诊断（schedMode / schedKeyGapMs / schedGroupGapMs /
            // schedWaitMs / schedStep）。成功行必须也带，否则没法算「每组第几把
            // 成功率最高」这类调参依据。
            ...schedTrace(),
            account: fingerprint(apiKey),
            ...(() => {
              const described = this.deps.describeKey?.(apiKey);
              return described !== undefined
                ? { accountLabel: described.label, accountRef: described.ref }
                : {};
            })(),
            session: fingerprint(options.sessionId),
          });
          break; // 额度随 response 保留，由外层 finally 在流结束后释放
        }
        const errText = await attempt.text().catch(() => '');
        const retryAfterMs = parseRetryAfterMs(attempt.headers.get('retry-after'));
        // 404 模型不可路由：标记失败且不轮换/不重试。
        const modelNotFound = attempt.status === 404 && isModelNotFoundText(errText);
        if (modelNotFound) {
          release();
          release = undefined;
          this.failedModels.add(options.model);
          throw httpError(attempt.status, errText, retryAfterMs);
        }
        // 🔴 2026-10-31（v0.5 P0）：bili 网关「终端态限流」（424 bili_throttle_terminal）短路。
        //
        // 为什么必须**在 classify429Body 之前**退出：该体 message 含 "rate-limited"（命中
        // message 兜底的 /rate.?limit/），会误分类成 kind='tpm' → 触发 `reportRateLimit('tpm')`
        // 记 strike 甚至**误踢运行态 key**、并推高 TPM 退避档位。但 424 是**账户池级熔断**
        // （bili 已停止放大，不因换 key/记 strike 而恢复），这些副作用全是误伤。
        // 正确动作只有一条：按 RATE_LIMIT 抛给宿主，providerRetryAfterMs 由 httpError 的
        // 424 特判给出（≈30s，对齐 bili 后台探针周期 ≤30s），由宿主自动退避重试。
        const biliTerminal = attempt.status === 424 && isBiliTerminalText(errText);
        if (biliTerminal) {
          release();
          release = undefined;
          throw httpError(attempt.status, errText, retryAfterMs);
        }
        // 429：SenseNova 渠道常态性限流，不代表账号异常。不冷却账号；默认不轮换 key
        // （一个会话固定使用一个 key，保护服务端按 key 命中的 prompt 缓存），直接抛
        // RATE_LIMIT 交宿主重试层自动退避后原 key 重试。quotaRotation 开启时，限流类
        // 429（见 classify429Body：8 / 429001 / insufficient_quota 等别名 / 未知形态）
        // 粘性切换到下一把未试过的 key 重试本次请求；环回无新 key 时**解除本会话粘性**
        // 并抛 RATE_LIMIT，避免永久锁死在已耗尽的 key 上（粘性本为保缓存，不应成死锁）。
        // 401 轮换路径不变。并发闸已在源头抑制并发超限，此处为兜底。
        const classified = classify429Body(errText);
        const quota429 = attempt.status === 429 && classified.quota;
        // 实时闪灯（2026-11-03）：真实 429 ⇒ 该 key 红闪（放在分类后、轮换/抛错前，
        // 保证无论 fixed 还是 adaptive 路径都会亮）。
        if (attempt.status === 429) this.deps.onKeyEvent?.({ key: apiKey, kind: 'rate-limit' });
        // 429001 分级探测档位：连续命中计数决定本次退避（3/5/10/15s，封顶后保持），
        // 命中即 +1——每次宿主重试都带一个递增的探测等待，成功后清零回到最短档。
        let dynamicFloorMs: number | undefined;
        // 池侧上报（2026-09-27）：只有 **tpm 类**才累计「连续命中」并在达阈值时踢出运行态。
        // rpm / rate 是秒级桶（15s 量级自愈，实测 `code 8` 走 15s 档），踢掉它们只会白白
        // 损失该 key 上的 prompt cache 命中率 ⇒ 只上报不计数，不参与踢出判定。
        //
        // 上报返回值同时带回「本事件发生时池的两态把数」，用于限流事件的诊断字段。
        let kickedThisAttempt = false;
        let poolStateThisAttempt: { running: number; blocked: number } | undefined;
        // 🔴 v0.2.8：池状态上报改为**无条件**（不再包在 `if (quotaRotation)` 里）。
        //
        // 原因（2026-10-27 实测）：配置丢失导致 quotaRotation 取到缺省 false 时，
        // 旧代码连 `poolRunning/poolBlocked` 都不写 ⇒ 错误记录里该字段整列为 undefined，
        // 现场表现为「80 个账户却一直卡在 Default」却没有任何池侧证据可查。
        // 上报本身只是读快照（不轮换、不改相位），无条件执行才能让诊断字段始终可用；
        // 「该不该换 key」仍由下方 `quotaRotate` 单独判定。
        if (classified.kind === 'tpm') {
          // W3：档位取入口快照（本轮内所有 internal attempt 共用同一档，不再就地递增）。
          dynamicFloorMs = entryProbeFloorMs;
          probeHitThisCall = true;
          const reported = this.deps.reportRateLimit?.(apiKey, 'tpm');
          kickedThisAttempt = reported?.kicked === true;
          poolStateThisAttempt = reported;
        } else if (classified.kind === 'rpm') {
          // 请求数限流走**独立**档位（上限 30s）：秒级窗口等 120s 没有收益（2026-09-24）。
          dynamicFloorMs = entryRpmFloorMs;
          rpmHitThisCall = true;
          poolStateThisAttempt = this.deps.reportRateLimit?.(apiKey, 'rpm');
        } else {
          poolStateThisAttempt = this.deps.reportRateLimit?.(apiKey, 'rate');
        }
        // v0.5 P1：组粒度联动退避 —— 任何 429（不分 kind）都让「本组整组退避 +
        // 同账户在其他组的 key 打账户级标记」。上层 keyPool 的 tpm 踢出判定继续
        // 并行工作（两者职责不同：keyPool 管「这把 key 连续命中」，组池管「这一轮
        // 的账户×key 组合整体退避」）。
        //
        // 🔴 2026-11-02：fixed 模式**必须跳过**这两步（实测根因）：
        // `reportRateLimit` 会让「本组整组冷却 90s 且随 strikes 指数翻倍」，而
        // `pickWithinGroup` 开头就检查 `cooldownUntil > now` ⇒ 组内第 1 把 429 后
        // 第 2/3/4 把**永远试不到**（11-01 晚 220 条日志 schedStep 全部 =1、
        // schedWaitMs 全部 =0 的直接原因），宿主每重试一次 strikes 再涨，冷却
        // 180s/360s 层层上涨。fixed 模式下组的「冷却」只有一种表达：
        // `finishGroup` 的组间定时 —— 4 把全试完才生效，这正是用户设计。
        // keyPool 的 tpm/rpm 上报保留（踢出阈值 2 次，4 把内不触发；且 fixed 的
        // pickWithinGroup 本就不过滤运行态，语义是「组内每把都要试到」）。
        const schedModeNow = groupPool?.config?.mode;
        const fixedSched = schedModeNow === 'fixed';
        if (attempt.status === 429 && !fixedSched) {
          groupPool?.reportRateLimit({
            key: apiKey,
            kind: classified.kind === 'quota_exhausted' ? 'quota_exhausted' : (classified.kind ?? 'rate'),
          });
          // v0.5 P1：AIMD 组间隙 —— 任何 429 都把「下一次组切换的间隔」乘性放大
          // （×1.5，封顶 30s）；连续 8s 无 429 后由成功分支 recordSuccess 加性衰减
          // （×0.95，下限 0.5s）。乘性放大比加性快，符合「限流超线性恶化」的事实。
          groupGap?.recordHit();
        }
        // W4：把这次限流落成一条结构化事件（异步、不阻塞、绝不抛）。
        // 两个出口各自补齐差异字段：轮换（不抛出，需在换 key 前记录被拒的 key）
        // 与抛出（此时才知道最终 providerRetryAfterMs）。
        // v0.5 P1：事件与成功日志一样带 groupIndex / groupGapMs（后者的取当前目标
        // gap——轮换 branch 在记录后才 recordHit，故字段反映的是「本次命中前」的 gap）。
        const eventFloorMs = dynamicFloorMs ?? classified.retryFloorMs;
        const currentGapMs = groupGap?.gapMs();
        const emitRateLimitEvent = (outcome: {
          rotated: boolean;
          providerRetryAfterMs?: number;
          /** 本 key 是否因本次命中被踢出运行态（2026-09-27 取代已移除的 `saturated`）。 */
          kicked?: boolean;
        }): void => {
          const described = this.deps.describeKey?.(apiKey);
          this.deps.errorLog?.()?.record({
            ts: new Date().toISOString(),
            model: options.model,
            status: attempt.status,
            code: extractErrorCode(errText),
            kind: classified.kind ?? '',
            quota: classified.quota,
            message: summarize(rateLimitDetail(errText)),
            // v0.5 P0：限流事件统一带 phase/result/latencyMs（与成功事件同口径，
            // 供面板「限流/全部」过滤与耗时统计）。
            phase: attemptPhase,
            result: 'error',
            latencyMs: Date.now() - attemptStart,
            ...(eventFloorMs !== undefined ? { retryFloorMs: eventFloorMs } : {}),
            ...(retryAfterMs !== undefined && retryAfterMs > 0 ? { retryAfterHeaderMs: retryAfterMs } : {}),
            ...(outcome.providerRetryAfterMs !== undefined ? { providerRetryAfterMs: outcome.providerRetryAfterMs } : {}),
            // 🔴 2026-09-24 新增：当前探测档位索引（0 起）。同日实测该值长期停在 6（=120s）
            // 而期间零成功 ⇒ 光看 retryFloorMs 无法区分"档位锁死"与"正常高档"。
            ...(classified.kind === 'tpm' || classified.kind === 'rpm'
              ? { probeHits: classified.kind === 'tpm' ? entryHits : entryRpmHits }
              : {}),
            // 🔴 2026-09-27 新增池侧诊断（**取代**已移除的 saturated）：
            //   kicked       本 key 是否因本次命中被踢出运行态（仅 tpm 类且达阈值时 true）
            //   poolRunning  事件产生时运行态把数
            //   poolBlocked  事件产生时阻塞态把数
            ...(outcome.kicked !== undefined ? { kicked: outcome.kicked } : {}),
            ...(poolStateThisAttempt !== undefined
              ? { poolRunning: poolStateThisAttempt.running, poolBlocked: poolStateThisAttempt.blocked }
              : {}),
            rotated: outcome.rotated,
            quotaRotation,
            attempt: attemptIndex,
            // v0.5 P1：组维度诊断字段（无组调度时不出现在日志里）。
            ...(groupInfo !== undefined ? { groupIndex: groupInfo.groupIndex } : {}),
            ...(currentGapMs !== undefined ? { groupGapMs: currentGapMs } : {}),
            // 2026-11-01：固定模式的四个旋钮 + 本次实际等待 + 组内序号。
            ...schedTrace(),
            account: fingerprint(apiKey),
            // 🔴 2026-09-27 新增两个**可读**字段（设置页「错误记录」新增两列）：
            //   accountLabel  账户可读名（如「账户 2」）
            //   accountRef    该 key 的 credential-ref 名（如 SENSENOVA_API_KEY_2）。
            //                 它是**环境变量名不是密钥值** ⇒ 脱敏断言仍然成立。
            // `account` 指纹保留不动：它用于去重与跨会话关联，两者互补。
            ...(described !== undefined ? { accountLabel: described.label, accountRef: described.ref } : {}),
            session: fingerprint(options.sessionId),
          });
        };
        // 🔴 2026-10-26（重试顺序修正）：撞 429 后**先原地等待重试**，再考虑换 key。
        //
        // 依据（今日真实 429 日志）：rps/rpm 是**账户级共享桶**，换 key 不增加任何配额；
        // 实测会话 a9ff64c7 一天刷出 1188 条 429，间隔 p50=0.13s、attempt 最高 23 ⇒ 全是
        // 「撞 429 → 立刻换下一把 key → 又 429」的自造噪音。把等待重试提到轮换**之前**，
        // 第一次 429 就等够时间再试，成功即止，不再空烧 20 把 key。
        // ── 固定间隔调度（2026-11-01，mode = 'fixed'）─────────────────────────
        //
        // 规则（与 AIMD 的区别：不再「撞一次就放大间隔」）：
        //   组内 1→2→3→4 顺序发，每把之间等 keyGapMs；
        //   一组用完（任一把成功，或 4 把全 429）后，该组在 groupGapMs 内不再参与轮换，
        //   指针切到下一组；直到所有组都还在窗口内，才抛给宿主。
        //
        // 为什么这样设计：快拒的 429（0.1-0.3s，网关层直接挡，请求没到上游）几乎零成本，
        // 真正该做的是「换一把再试」而不是「睡更久」。实测 v0.2.8 以 0.12s/次的节奏连发
        // 519 次、0 次 424 触发，说明快速轮换本身不会把网关打到熔断。
        const schedCfg = groupPool?.config;
        if (attempt.status === 429 && schedCfg?.mode === 'fixed' && groupPool !== undefined) {
          const curGroup = groupPool.watchKey(apiKey)?.groupIndex;
          if (curGroup !== undefined) {
            // ① 同组还有没试过的 key → 等 keyGapMs 后换下一把（不换组）
            const sibling = groupPool.pickWithinGroup(curGroup, tried);
            if (sibling !== undefined && options.signal?.aborted !== true) {
              const rejectedKey = apiKey;
              release?.();
              release = undefined;
              const keyGap = Math.max(0, schedCfg.keyGapMs);
              // 日志埋点：先记「本次准备睡多久」再记事件 —— 事件行必须能读出这次
              // 429 之后等了 keyGapMs 才发下一把，否则调参时看不出节奏。
              schedWaitMs = keyGap;
              emitRateLimitEvent({ rotated: true, kicked: kickedThisAttempt });
              if (keyGap > 0) await abortableSleep(keyGap, options.signal);
              tried.add(rejectedKey);
              apiKey = sibling;
              rotations += 1;
              continue;
            }
            // ② 本组耗尽 → 记账，然后走一步**宏观轮转**
            //
            // 2026-11-02 用户设计：宏观单位是**账户**，不是组。账户按固定序轮转、
            // 永不跳过；每个账户各自持有组游标，轮到它时才决定用哪一组。于是 429 的
            // 下一步是**下一个账户**，而不是同账户的下一个组 —— 同账户限流是连锁的，
            // 换组没有意义；而「不跳过账户」保住了同账户两次使用之间的最短间隔。
            //
            // 一次完整遍历 = max(组数) 个宏观周期（每个周期每个账户各走一步）；
            // `schedRound` 记的是完整遍历次数，不是宏观周期数 —— 预算来自设置页的
            // `scheduling.roundBudget`（默认 2，可调 1-10），走满预算仍全败才抛宿主。
            // 4 账户 × 5 组、预算 2 时 = 2 × 20 = 40 个宏观周期（160 次尝试）。
            tried.add(apiKey);
            groupPool.finishGroup(curGroup, schedCfg.groupGapMs);
            {
              const roundBudget = Math.max(1, Math.floor(schedCfg.roundBudget));
              for (;;) {
                const slot = groupPool.pickNextSlot(tried);
                if (slot !== undefined) {
                  emitRateLimitEvent({ rotated: true, kicked: kickedThisAttempt });
                  groupPool.beginGroup(slot.groupIndex);
                  release?.();
                  release = undefined;
                  apiKey = slot.key;
                  rotations += 1;
                  break;
                }
                // 所有账户的当前组都不可用 ⇒ 这一轮走完
                if (schedRound >= roundBudget) {
                  // ③ 走满轮次预算仍全败 → 抛宿主。pra = 最早可用组还剩多久（通常
                  // 就是 groupGapMs 的尾部，秒级），宿主按它退避后重进（轮次归 1）。
                  const waitMs = groupPool.earliestAvailableIn();
                  const pra = Math.max(1_000, Math.min(waitMs > 0 ? waitMs : schedCfg.groupGapMs, QUOTA_RETRY_AFTER_CEILING_MS));
                  release?.();
                  release = undefined;
                  const failure = httpError(attempt.status, errText, pra, pra);
                  emitRateLimitEvent({
                    rotated: false,
                    kicked: kickedThisAttempt,
                    ...(failure.failure.providerRetryAfterMs !== undefined
                      ? { providerRetryAfterMs: failure.failure.providerRetryAfterMs }
                      : {}),
                  });
                  throw failure;
                }
                // 本轮结束：等最早可用组 → 清 tried → 进下一轮。
                // 等待放在插件内而非宿主：宿主退避会叠加自己的预算与日志噪音，
                // 而这里的等待就是组间定时本身，等完立刻续发，节奏可预测。
                const waitMs = groupPool.earliestAvailableIn();
                if (waitMs > 0 && options.signal?.aborted !== true) {
                  release?.();
                  release = undefined;
                  schedWaitMs = waitMs;
                  emitRateLimitEvent({ rotated: true, kicked: kickedThisAttempt });
                  await abortableSleep(waitMs, options.signal);
                }
                tried.clear();
                schedRound += 1;
              }
              continue;
            }
          }
        }

        const cap = connection.connectRetry?.maxRetries ?? 1;
        const waitBase =
          connection.connectRetry?.modelWaitMs?.[options.model] ??
          connection.connectRetry?.waitMs ??
          MODEL_CONNECT_RETRY_WAIT_MS[options.model] ??
          DEFAULT_CONNECT_RETRY_WAIT_MS;
        if (attempt.status === 429 && internalRetries < cap && options.signal?.aborted !== true) {
          internalRetries += 1;
          // 释放并发额度再等：不占槽位（同 key 其他会话不被误排队）。
          release?.();
          release = undefined;
          await abortableSleep(waitBase, options.signal);
          continue;
        }

        // 配额类 429 且开关开启：轮换到下一把本请求未试过的 key（tried 集合做单次
        // 请求内防乒乓——每次宿主重试都会清空 tried、重新探测各 key，因此配额恢复
        // 或另一把 key 空闲时下一次重试即可切过去；不再用跨请求环回 Set，那会把
        // 会话永久锁死在已耗尽的 key 上干等退避）。
        const quotaRotate = quota429 && quotaRotation;
        const rotatable = attempt.status === 401 || quotaRotate;
        // 🔴 2026-09-27：原 `rotationAllowed = (status === 401 || !saturated)` 守卫已随饱和
        // 机制一起移除。轮换不再被任何全局标志抑制 ——「该不该继续换」由 key 池的运行态
        // 列表表达，而池的 `pickNext` 在候选耗尽时自会返回 undefined，无需这里再加闸。
        if (rotatable && options.signal?.aborted !== true && rotations < connection.accountCount) {
          // 'quota-exhausted' 不写任何账号状态；401 仍走禁用轮换。
          // `tried` 作为 exclude 交给池：池在运行态环回时会跳过本轮已试过的 key，并在
          // 运行态候选耗尽时借用阻塞态中「阻塞最久」的一把（**不改变其相位**）。
          const next = await this.deps.rotateApiKey(
            apiKey,
            attempt.status === 401 ? 'invalid-credential' : 'quota-exhausted',
            tried,
          );
          if (next !== undefined && !tried.has(next)) {
            // W4：必须在 `apiKey = next` **之前**记录 —— 事件里的 account 指纹要指向
            // 被拒的那把 key，而不是即将接管的新 key。
            if (attempt.status === 429) emitRateLimitEvent({ rotated: true, kicked: kickedThisAttempt });
            const rejectedKey = apiKey;
            // 预流轮换：先释放旧 key 额度，下一轮为新 key 重新获取。
            release();
            release = undefined;
            apiKey = next;
            rotations += 1;
            // v0.5 P1：组间间隙（AIMD）。只在**真的换到了另一组**时等待 ——
            // 同组内换 key 不触发组间隙（同一单位请求组内的轮换无需降速，
            // 否则一次 429 就要多睡 gap × 组内 key 数，违背「组容量=A 并发」的
            // 吞吐意图）。gap 值已在本次 429 上报时被 recordHit ×1.5 放大过。
            if (attempt.status === 429 && groupGap !== undefined) {
              const nextGroup = groupPool?.watchKey(next)?.groupIndex;
              const prevGroup = groupPool?.watchKey(rejectedKey)?.groupIndex;
              if (nextGroup !== undefined && prevGroup !== undefined && nextGroup !== prevGroup) {
                const gapMs = groupGap.gapMs();
                if (gapMs > 0) await abortableSleep(gapMs, options.signal);
              }
            }
            if (quotaRotate) {
              this.quotaStickyKeys.set(options.sessionId, next); // 粘住新 key
              // 2026-09-16 实测修订：此处原为 `this.tpmHitCounts.delete(sessionId)`
              // （理由"新 key 配额新鲜，探测档位归零"）。但实测 2 把 key 会被**同时打满**，
              // 每次 429 都必然轮换 → 计数被反复清零 → 档位永远停在最短的 3s，
              // TPM_PROBE_BACKOFF_STEPS_MS 的后几档全是死代码（0916 日志：268 次
              // 429001 的 delayMs 无一例外都是 3000）。计数改为一律保留，
              // 只在请求真正成功时清零（见下方 `if (attempt.ok)`），使退避能真正升级。
              //
              // 🔴 2026-09-27 新增：被拒的 key 若刚被踢入阻塞态，要**清扫所有会话**指向它
              // 的粘性指针。否则那些会话下次仍以它为偏好起点 —— 虽然池会在 pickStart 处
              // 校验并落到运行态的正确一把，但留着失效指针会让「粘性保 cache」的意图失真。
              if (kickedThisAttempt) {
                for (const [session, sticky] of this.quotaStickyKeys) {
                  if (sticky === rejectedKey) this.quotaStickyKeys.delete(session);
                }
              }
            }
            continue;
          }
        }
        // 轮换候选已耗尽（或开关关闭）：限流类 429 解除本会话粘性，让下一次宿主重试从池里
        // 重新选择（可能回到先前暂时限流、此刻已恢复的 key），而不是固定卡在同一把 key 上。
        // 池的相位状态不受此影响 —— 它是池级共享的，与本会话粘性无关。
        if (quotaRotate) {
          this.quotaStickyKeys.delete(options.sessionId);
          // ⚠️ 不得在此清零 tpmHitCounts / rpmHitCounts：那两个是「退避档位」的推进计数，
          // 若在耗尽时清零，最需要长退避的「全部 key 都已打满」场景反而会退回 3s 高频探测。
          //
          // 🔴 2026-09-27：原 `this.quotaSaturated.set(probeKey, ...)` 已随饱和机制移除 ——
          // 「哪些 key 暂不可用」现在由 key-pool 的运行态列表表达，且可被探测主动解除。
        }
        release?.();
        release = undefined;
        const failure = httpError(attempt.status, errText, retryAfterMs, dynamicFloorMs);
        // W4：记录的 providerRetryAfterMs 与真正抛给宿主的是同一个值（含单向上抖）。
        if (attempt.status === 429) {
          emitRateLimitEvent({
            rotated: false,
            kicked: kickedThisAttempt,
            ...(failure.failure.providerRetryAfterMs !== undefined
              ? { providerRetryAfterMs: failure.failure.providerRetryAfterMs }
              : {}),
          });
        }
        throw failure;
      }

      if (response === undefined) {
        // 不可达：循环要么 break（成功）要么 throw；仅用于满足明确赋值分析。
        throw new LlmError('llm-sensenova: SenseNova API returned no response', failureCode('PROVIDER_PROTOCOL_ERROR'));
      }
      if (response.body === null) {
        throw new LlmError('llm-sensenova: SenseNova API returned no response body', failureCode('PROVIDER_PROTOCOL_ERROR'));
      }
      yield* parseOpenAiSse(response.body, options.signal, streamIdleMs);
    } finally {
      for (const cleanup of connectCleanups) cleanup();
      release?.();
      // W3：整轮（含轮换出的所有 internal attempt）只消耗一档。成功已在循环内清零，
      // 故仅在「本轮撞过 tpm 且最终未成功」时推进；本轮没撞 tpm（如纯传输错误、
      // code 8 速率桶）则档位不动。
      if (probeHitThisCall && !probeResetBySuccess) {
        this.tpmHitCounts.set(probeKey, entryHits + 1);
      }
      // RPM 计数独立推进（2026-09-24）：不共用 TPM 计数，理由见 rpmHitCounts 注释。
      if (rpmHitThisCall && !probeResetBySuccess) {
        this.rpmHitCounts.set(probeKey, entryRpmHits + 1);
      }
    }
  }
}
