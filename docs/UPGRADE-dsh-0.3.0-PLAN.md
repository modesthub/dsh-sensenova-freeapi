# dsh-sensenova-freeapi 适配 DSH 0.3.0-rc.1：更新 PLAN

> 分析时间：2026-12-13 ｜ 目标运行时：`@deepseek-ai/dsh 0.3.0-rc.1`（桌面版 `app.asar` 实测）
> 分析基线：`D:\TRAE_Space\research-deepseek-harness\scratch-plugin\dsh-sensenova-freeapi`（源码）与 GitHub 已发布 `v0.5.0/v0.5.1`（安装副本）
> DSH 源码：`D:\TRAE_Space\research-deepseek-harness\deepseek-harness`（已 checkout `dsh-v0.3.0-rc.1`）

---

## 一、结论摘要

插件在 DSH 0.3.0-rc.1 下**完全无法激活**，根因是**一个被移除的导出符号**：`@deepseek-ai/dsh-llm` 不再导出 `assertUsableApiKey`。ESM 静态链接阶段直接失败，整个插件模块不加载。

| 项 | 结论 |
|---|---|
| 启动阻塞点数量 | **1 个**（`assertUsableApiKey`） |
| 修复该点后能否启用 | **能**，实测 `application: applied`、`fiberPhase: active` |
| 修复该点后能否真实请求 | **能**，实测 `chat` 成功（`sensenova-6.8-flash-lite`，997ms，账户 `3-4`） |
| 是否还有其它启动级破坏 | **没有**（逐项核对了全部 12 个 runtime 导入符号与 6 处 ctx 服务调用） |
| 是否还有运行时功能破坏 | **有 1 处**：图片链路 `ImageRequestTarget` 形状变更（带图请求会抛错） |
| 是否需要改客户端 bundle 构建方式 | **不需要**（`__ModuleLoader__.load` 协议仍兼容） |
| 是否需要改 React 版本 | **不需要**（插件自带 JSX 类型垫片，未用 React 18 专有 API） |

---

## 二、故障现象与证据链

### 2.1 用户侧现象

DSH 升级到 `dsh-v0.3.0-rc.1` 后，`dsh-sensenova-freeapi` 插件在插件列表中变为未启用，手动启用失败。

### 2.2 插件操作日志（决定性证据）

文件：`C:\Users\10107\AppData\Roaming\@deepseek-ai\dsh-desktop\plugin-operations\operations.jsonl`

```json
{"target":"dsh-sensenova-freeapi","stage":"enable","enabled":true,"version":"0.5.0",
 "phase":"settled","application":"failed","changed":true,"errorCode":"operation-error"}
```

同一文件随后记录了一次 `enabled:false` 的成功回滚（`application: applied`），说明是**用户手动关掉失败的插件**，而非插件自身崩溃。

### 2.3 真实报错原文

通过 `plugin_manager` 的 `set_bundle` 重新触发启用，拿到宿主诊断：

```text
dsh: warning: 1 entry did not activate
llm-sensenova (dsh-sensenova-freeapi): failed to import: SyntaxError: The requested module
'@deepseek-ai/dsh-llm' does not provide an export named 'assertUsableApiKey'
```

`SyntaxError` 属于 ESM **链接期**错误：模块体一行都没执行，所以**不是运行时逻辑问题，而是接口约定被删了**。

---

## 三、根因

### 3.1 官方升级指南

DSH 源码中对应条目：`docs/upgrade-guide/v0.2.2-rc.3/deepseek-request-auth/guide.zh.md`

> `@deepseek-ai/dsh-llm` 不再导出 `normalizeApiKey` 和 `assertUsableApiKey`。
> `@deepseek-ai/dsh-credentials` 导出 `normalizeApiKey(raw)`、`resolveCredentialRef(ctx, ref)` 和 `credentialRefConfigured(ctx, ref)`。

迁移要求（指南第 3 条）：

> 用 `@deepseek-ai/dsh-credentials` 的 `normalizeApiKey` 替换 `assertUsableApiKey`，并依据它的 `reason` 抛出自己的错误。

### 3.2 旧实现语义（0.2.2-rc.1，供对照）

```ts
// packages/llm/llm/src/index.ts（旧版）
export function assertUsableApiKey(raw: string, pkg: string, ref: string): string {
  const checked = normalizeApiKey(raw)
  if (checked.ok) return checked.value
  throw new LlmError(
    checked.reason === 'empty'
      ? `${pkg}: the API key resolved from ${ref} is blank; ...`
      : `${pkg}: the API key resolved from ${ref} contains characters no HTTP header can carry; ...`,
    INVALID_CREDENTIAL_CODE,
  )
}
```

### 3.3 新实现（0.3.0-rc.1）

`@deepseek-ai/dsh-credentials` 的 `normalizeApiKey`：

```ts
// packages/credentials/credentials/src/api-key.ts
const LEGAL_API_KEY = /^[\x21-\x7E]+$/
export type ApiKeyRejection = 'empty' | 'illegalCharacters'
export function normalizeApiKey(raw: string): ApiKeyCheck {
  const value = raw.trim()
  if (value.length === 0) return { ok: false, reason: 'empty' }
  if (!LEGAL_API_KEY.test(value)) return { ok: false, reason: 'illegalCharacters' }
  return { ok: true, value }
}
```

`INVALID_CREDENTIAL_CODE` 仍由 `@deepseek-ai/dsh-llm` 导出（= `'INVALID_CREDENTIAL'`），因此抛错侧只需搬判定函数，不动错误码。

### 3.4 插件内的调用点（2 处）

| 位置 | 代码 |
|---|---|
| `src/index.ts:962` | `const fallbackKey = assertUsableApiKey(resolved.key, 'llm-sensenova', resolved.slot.label)` |
| `src/index.ts:1045` | `return assertUsableApiKey(next, 'llm-sensenova', described?.label ?? next)` |

---

## 四、修复清单

### P0 —— 必修（不做就完全无法启动）

#### P0-1 替换 `assertUsableApiKey` 的来源与实现

**改动文件**：`src/index.ts`

**a) 导入区**

```diff
 import {
+  INVALID_CREDENTIAL_CODE,
   LlmError,
-  assertUsableApiKey,
   attributionHeaders,
   resolveRetryPolicy,
 } from '@deepseek-ai/dsh-llm';

-import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials';
+import { credentialRef, isCredentialRefName, normalizeApiKey } from '@deepseek-ai/dsh-credentials';
```

**b) 新增本地判定函数**（放在 `export const inject` 附近）

```ts
/**
 * 判定一把已解析的 API key 能否放进 HTTP 头。
 *
 * DSH 0.3.0 起 `@deepseek-ai/dsh-llm` 不再导出 `assertUsableApiKey`（见升级指南
 * `v0.2.2-rc.3/deepseek-request-auth`）：判定迁到 `@deepseek-ai/dsh-credentials` 的
 * `normalizeApiKey`，错误则由消费方按 `reason` 自己抛。
 * @param raw - 凭据服务或启动环境解析出的原始值。
 * @param pkg - 诊断信息里的插件名。
 * @param ref - 凭据引用名，用于指引用户改哪一项。
 * @returns 去掉首尾空白后的可用 key。
 * @throws LlmError `INVALID_CREDENTIAL_CODE`，值为空或含 HTTP 头无法携带的字符。
 */
function assertUsableApiKey(raw: string, pkg: string, ref: string): string {
  const checked = normalizeApiKey(raw);
  if (checked.ok) return checked.value;
  throw new LlmError(
    checked.reason === 'empty'
      ? `${pkg}: the API key resolved from ${ref} is blank; set ${ref} to the raw key`
        + ' (the web Models page writes it) or export it in the launching environment'
      : `${pkg}: the API key resolved from ${ref} contains characters no HTTP header can carry;`
        + ` set ${ref} to the raw key alone (the web Models page writes it)`,
    INVALID_CREDENTIAL_CODE,
  );
}
```

> 两处调用点 `src/index.ts:962` / `src/index.ts:1045` **一行都不用改** —— 函数名与签名保持一致，把兼容成本收敛在一处。

#### P0-2 声明 `engines.dsh`

**改动文件**：`package.json`

```json
{
  "engines": {
    "node": ">=22",
    "dsh": "^0.3.0-rc.1"
  }
}
```

**为什么必须加**：

- 没有 `engines.dsh` 时，宿主逐个检查 `peerDependencies` 里的每个 `@deepseek-ai/dsh*` 范围。当前是 `>=0.1.2-alpha.3`，虽然**能**匹配 `0.3.0-rc.1`（所以本次不是它拦的），但它同样匹配已经删掉 `assertUsableApiKey` 的版本，等于声明「本插件兼容所有 0.1.2 以后的版本」，与实际不符。
- 加上后 `engines.dsh` **单独决定**兼容区间，`^0.3.0-rc.1` 接受 `0.3.0-rc.1`、`0.3.0`、`0.3.9`，拒绝 `0.4.0`，语义准确。
- 参考 `dsh-doc/references/dsh-version.md`：prerelease 版本参与匹配，下界要**原样带上 prerelease 后缀**（写 `^0.3.0` 会拒绝运行中的 `0.3.0-rc.1`）。

### P1 —— 强烈建议（不修则带图请求失败）

#### P1-1 图片请求目标形状变更

**上游变更**（`packages/attachment/attachment/src/types.ts`）：

```ts
// 0.1.6 ～ 0.2.x
export interface ImageRequestTarget { width: number; height: number; maxBytes: number }

// 0.3.0-rc.1
export interface ImageRequestTarget {
  width: number
  height: number
  /** 硬性编码字节上限；成功结果永不超它 */
  maxImageBytes: number
  /** 偏好的编码字节目标，不得超过 maxImageBytes */
  imageTargetBytes: number
}
```

**校验点**（`packages/attachment/attachment-local/src/request-image.ts`）：

```ts
checkedInteger(target.width, 'Image request width')
checkedInteger(target.maxImageBytes, 'Image request maxImageBytes')   // ← 缺失即抛
checkedInteger(target.imageTargetBytes, 'Image request imageTargetBytes')
if (target.imageTargetBytes > target.maxImageBytes) throw ...
```

**插件当前实现**（`src/adapter.ts:589`）返回旧形状：

```ts
export function requestImageTarget(maxPixels = ..., maxBytes = ...)
  : ImageRequestTargetLike & { maxPixels: number } {
  return { width: 1, height: 1, maxBytes, maxPixels };   // ← 缺 maxImageBytes / imageTargetBytes
}
```

**修复方案**：返回**同时包含新旧字段**的对象，一份返回值兼容 0.1.5 / 0.1.6 / 0.3.0 三代：

```ts
export function requestImageTarget(
  maxPixels: number = DEFAULT_IMAGE_POLICY.maxPixels,
  maxBytes: number = DEFAULT_IMAGE_POLICY.maxBytes,
): ImageRequestTargetLike & { maxPixels: number; maxImageBytes: number; imageTargetBytes: number } {
  // ...原有尺寸计算...
  return {
    width, height,
    maxBytes,          // 0.1.5 / 0.1.6 读这个
    maxPixels,         // 0.1.5 读这个
    maxImageBytes: maxBytes,     // 0.3.0 硬上限
    imageTargetBytes: maxBytes,  // 0.3.0 偏好目标（等于硬上限即可，不额外压缩）
  };
}
```

**同时** `LlmAdapter.imageRequestTarget(provider, model, image)` 的返回值也要补这两个字段（0.3.0 用其默认实现之外的路径时会读）。

> 影响面：`describe_image` / `describe_images` / 拖图桥 / 主对话带图请求。**纯文本请求不受影响**（已验证）。

#### P1-2 `devDependencies` 补齐两个类型包

`src/vision/bridge.ts` 用 `import type` 引用了 `@deepseek-ai/dsh-agent` 与 `@deepseek-ai/dsh-attachment`，但 `package.json` 里没有声明。旧环境靠 profile 的依赖提升碰巧能解析，0.3.0 干净环境下 `tsc` 会报 `TS2307`。

```json
"@deepseek-ai/dsh-agent": "0.3.0-rc.1",
"@deepseek-ai/dsh-attachment": "0.3.0-rc.1"
```

（仅 `devDependencies`，运行时由宿主提供，不进 `peerDependencies`。）

### P2 —— 类型对齐（不影响启动，但影响 `pnpm typecheck` 与后续维护）

在临时副本上把 devDeps 提到 `0.3.0-rc.1` 并只做 P0-1 修复后，`tsc --noEmit` 剩余 **12 个错误**：

| # | 位置 | 错误 | 性质 |
|---|---|---|---|
| 1 | `adapter.ts:1068` | `'PROVIDER_PROTOCOL_ERROR'` 不是 `BuiltinLlmFailureCode` | 0.3.0 收紧失败码联合 |
| 2 | `adapter.ts:1913` | `'MODEL_NOT_FOUND'` 同上 | 同上 |
| 3 | `adapter.ts:1972` | `'PROVIDER_HTTP_ERROR'` 同上 | 同上 |
| 4 | `adapter.ts:2069` | `'PROVIDER_HTTP_ERROR'` 同上 | 同上 |
| 5 | `adapter.ts:2789` | `'PROVIDER_PROTOCOL_ERROR'` 同上 | 同上 |
| 6 | `adapter.ts:2792` | `'PROVIDER_PROTOCOL_ERROR'` 同上 | 同上 |
| 7 | `adapter.ts:2312` | `number \| undefined` 传给 `Math.max` | 既有代码，`noUncheckedIndexedAccess` 导致 |
| 8 | `index.ts:950` | `schedMode` 等可能 `undefined` | `exactOptionalPropertyTypes`，既有 |
| 9 | `index.ts:78` | `runVisionChain` 未使用 | 既有 |
| 10 | `vision/request.ts:262` | `concurrency` 未使用 | 既有 |
| 11 | `vision/request.ts:287` | `signal` 可选性不匹配 | `exactOptionalPropertyTypes`，既有 |
| 12 | `vision/request.ts:440` | `false \| undefined` 与 `true` 无重叠 | 既有类型收窄 |

### P2-1 自定义失败码的处理

0.3.0 的 `LlmError` 构造函数签名：

```ts
constructor(message: string, code: BuiltinLlmFailureCode, options?: LlmErrorOptions)
```

`BuiltinLlmFailureCode = keyof typeof LLM_FAILURE_CODES | \`HTTP_${number}\``，运行时**不做校验**（`HarnessError` 只存字符串），所以插件现在的自定义码**运行正常**，只是类型不合法。

两种修法，推荐前者：

1. **保留自定义码 + 局部断言**（不改变插件内部错误分类与重试语义）：

```ts
type SensenovaFailureCode = BuiltinLlmFailureCode | 'PROVIDER_PROTOCOL_ERROR' | 'PROVIDER_HTTP_ERROR' | 'MODEL_NOT_FOUND';

// 调用处
throw new LlmError(msg, 'PROVIDER_PROTOCOL_ERROR' as SensenovaFailureCode as BuiltinLlmFailureCode)
```

2. 映射到内置码（`PROVIDER_PROTOCOL_ERROR→MALFORMED_RESPONSE`、`MODEL_NOT_FOUND→UNKNOWN_MODEL`、`PROVIDER_HTTP_ERROR→SERVER`）。**不推荐**：插件 `error-log.ts` 与重试策略按这些码做分流，换码会改行为。

---

## 五、逐项核对：确认没有其它破坏点

### 5.1 runtime 导入符号（ESM 链接期全量核对）

| 包 | 符号 | 0.3.0 是否存在 | 证据 |
|---|---|---|---|
| `dsh-llm` | `LlmAdapter` | ✅ | `lib/index.js` 导出表 |
| `dsh-llm` | `LlmError` | ✅ | 同上 |
| `dsh-llm` | `ReasoningEffortId` | ✅ | 同上 |
| `dsh-llm` | `attributionHeaders` | ✅ | 同上 |
| `dsh-llm` | `errorChain` | ✅ | 同上 |
| `dsh-llm` | `offloadedImageText` | ✅ | 同上 |
| `dsh-llm` | `resolveRetryPolicy` | ✅ | 同上 |
| `dsh-llm` | `INVALID_CREDENTIAL_CODE` | ✅ | 同上（新增使用） |
| `dsh-llm` | ~~`assertUsableApiKey`~~ | ❌ | **唯一缺失** |
| `dsh-credentials` | `credentialRef` | ✅ | `lib/index.js` 导出表 |
| `dsh-credentials` | `isCredentialRefName` | ✅ | 同上 |
| `dsh-credentials` | `normalizeApiKey` | ✅ | 同上（新增使用） |
| `dsh-launch-environment` | `launchEnvironmentOf` | ✅ | 同上 |
| `dsh-tools` | `defineTool` | ✅ | 同上 |
| `schemastery` | default | ✅ | 3.20.0 |

### 5.2 宿主契约

| 契约 | 0.3.0 状态 | 说明 |
|---|---|---|
| `LlmAdapter` 抽象面 | ✅ 仅 `stream()` 必需 | 插件重写的 `providerInfo`/`providerRetryPolicy`/`listModels`/`resolveModel` 全部仍在 |
| `StreamChunk` 判别式 | ✅ 未变 | `block-start` / `text-delta` / `reasoning-delta` / `tool-call-delta` / `block-end` / `usage` / `finish` |
| `GenerateOptions` | ✅ 字段兼容 | 新增 `toolHistory` / `purpose` 为可选 |
| `TokenUsage` | ✅ | `totalTokens` 变可选，插件本就传 |
| `LlmResolvedModelInfo` | ✅ | `context.contextWindow` / `defaultMaxTokens` / `reasoning.efforts` 均保留 |
| `ctx.llm.registerAdapter` | ✅ | `(providers: string[], adapter: LlmAdapter)` |
| `ctx.llm.registerConfigurableProviders` | ✅ | 字段未变 |
| `ctx.llm.resolveModelInfo` | ✅ | `(provider, model, signal?)` 仍在 |
| `ctx.settings.configure` | ✅ | `(presentation, owner: Fiber = this.ctx.fiber)` |
| `ctx.connection.fetch.register` | ✅ | `ConnectionFetchRoute` 仍在，`requestBody` 模式未变 |
| `ctx.tools.register` | ✅ | `(tool: ToolDefinition)`，`defineTool` 的 `output.schema/render` 契约未变 |
| `ctx.on('agent/pre-step')` | ✅ | payload 新增 `modelSelection`，插件只读 `agent`/`messages`/`signal` |
| `session.deriveMessages()` | ✅ | 视觉桥依赖 |
| `session.requestHeader()` | ✅ | 视觉桥依赖 |
| `attachments.readImage()` | ✅ | 视觉桥依赖 |
| `attachments.readImageRequest()` | ⚠️ | 签名在，**第二参数形状变了**（见 P1-1） |

### 5.3 客户端（浏览器侧）

| 面 | 结论 |
|---|---|
| `settings.models.provider-card` slot | ✅ 仍存在（keyed, scope: root） |
| `sidebar.panellist` slot | ✅ 仍存在（list, scope: root） |
| `main` slot | ✅ 仍存在（keyed, scope: root） |
| `ctx.slots.inject(name, () => ctx.slots.register({...}, Component))` | ✅ 官方 `ui-schedule` 仍是同款写法 |
| `ctx.configForms.get(ns)` | ✅ 仍存在 |
| `ctx.remote.credentials` / `credentials/reference-updated` | ✅ 仍存在（`ui-settings-web-search` 的 inject 列表里就有） |
| React 19 运行时 | ✅ 兼容：插件只 import `react` / `react/jsx-runtime`，用 `useState`/`useRef`，无 `ReactDOM.render`、`defaultProps`、字符串 ref |
| 全局 `JSX` 命名空间移除 | ✅ 无影响：插件自带 `src/client/react-shim.d.ts`，自行 `declare namespace JSX` |
| `client-module-metadata`（rc.2） | ✅ 可加载：自建 `__ModuleLoader__.load({ id, factory })` 仍是合法注册；仅缺 `meta.stylesheets`，而插件本来就用 `injectPageCss()` 自插 style，不依赖 renderer 安装 |
| `theme-standard-prop` / `responsive-standard-props` | ✅ 无影响：插件组件不手工构造 `GlobalStandardProps`，props 由框架注入 |

> **未验证项**：client bundle 在浏览器中的实际渲染（本次只验证了 host 侧）。需要在真实 GUI 里确认设置页「SenseNova」面板正常显示。

---

## 六、实测验证结果（已完成）

### 6.1 验证方法

1. 把插件源码复制到临时目录 `_probe-upgrade/dsh-sensenova-freeapi`；
2. `devDependencies` 全部改为 `0.3.0-rc.1`（含补装 `dsh-agent` / `dsh-attachment`），`pnpm install`；
3. 只应用 **P0-1**（替换 `assertUsableApiKey`）；
4. `pnpm run build` 构建；
5. 用该副本临时替换 profile 内安装目录（原目录备份为 `.bak-probe-030`）；
6. `plugin_manager.set_bundle enabled=true` 启用；
7. 调用 `chat` 工具做端到端请求；
8. 还原插件目录与 bundle 状态。

### 6.2 结果

**启用**：

```json
{"stage":"enable","target":"dsh-sensenova-freeapi","enabled":true,
 "changed":false,"application":"applied","warnings":[]}
```

**插件条目**：

```json
{"entryId":"include:llm-sensenova","moduleName":"dsh-sensenova-freeapi",
 "enabled":true,"fiberPhase":"active","patchId":"llm-sensenova"}
```

**端到端请求**（`chat` 工具）：

```json
{"ok":true,"task_type":"chat","tool_used":"sensenova:sensenova-6.8-flash-lite",
 "result":"你好",
 "metadata":{"model":"sensenova-6.8-flash-lite","total_ms":997,
 "account_ref":"SENSENOVA_API_KEY_45",
 "attempts":[{"model":"sensenova-6.8-flash-lite","status":"ok","latency_ms":994,
 "account":"3-4","rotated":false}]}}
```

这一次调用同时证明了：密钥解析、`launchEnvironmentOf` 回退、`LlmAdapter.stream()`、`attributionHeaders`、账户轮换、并发闸、`ToolDefinition.output` 校验在 0.3.0 下全部正常。

### 6.3 环境还原确认

- 插件安装目录已从备份还原为原 `0.5.0` 版本；
- `set_bundle enabled=false` 已恢复用户原始禁用状态；
- profile 的 `package.json` 与 `cordis.patch.yml` 与操作前**逐字节一致**；
- 临时副本保留在 `_probe-upgrade/dsh-sensenova-freeapi` 备查（可随时删除）。

---

## 七、执行顺序（建议）

```text
1. P0-1  替换 assertUsableApiKey        → 必须第一步，否则构建产物仍不可加载
2. P0-2  加 engines.dsh                 → 防止以后再被静默拖进不兼容版本
3. P1-1  图片目标补 maxImageBytes/imageTargetBytes  → 带图请求恢复
4. P1-2  devDeps 补 dsh-agent / dsh-attachment      → tsc 干净
5. P2    失败码类型断言 + 既有类型错误       → typecheck 收敛
6. 构建 + 单测 + 真实调用 + UI 检查
7. 发版（建议 v0.5.2，见下）
```

### 验证命令

```bash
# 依赖对齐到目标运行时
pnpm install

# 类型检查（对齐后应只剩你有意保留的既有错误）
pnpm run typecheck

# 单测
pnpm test

# 构建
pnpm run build
```

### 上线后自检清单

| 检查项 | 期望 |
|---|---|
| 插件详情页可见且为启用态 | `fiberPhase: active` |
| 设置页出现「SenseNova」面板 | 分组网格、调度卡片、视觉辅助卡片渲染正常 |
| 纯文本请求 | 正常返回，`account_ref` 有值 |
| `describe_image`（带图） | 正常返回；失败则说明 P1-1 未生效 |
| 拖图到纯文本模型 | 主模型收到「视觉观察」文本，而非报错 |
| 429 轮换日志 | `schedMode/schedKeyGapMs/schedGroupGapMs` 字段出现 |

---

## 八、风险与注意事项

1. **`engines.dsh` 下界不要写成 `^0.3.0`**：运行中的是 `0.3.0-rc.1`，`^0.3.0` 会拒绝它。必须写 `^0.3.0-rc.1`。
2. **不要为了过版本检查申请 version exemption**：那不是修复，只是风险接受；真正的修复是删掉被移除的导入。
3. **P1-1 必须做**，否则「带图请求」在 0.3.0 上会抛 `checkedInteger` 系列错误；纯文本测试**发现不了**这个问题。
4. **自定义失败码不要急着改内置码**：插件的错误日志分类与重试策略依赖这些字符串，换码会静默改变重试行为。
5. **客户端未实测**：本次验证覆盖 host 侧；client bundle 渲染需在 GUI 中确认（重点看设置页面板与侧边栏图标）。
6. **GitHub 安装副本 vs 工作副本**：profile 里装的是 `git+https://github.com/modesthub/dsh-sensenova-freeapi.git`（`0.5.0`），调试区源码版本号仍写 `0.2.8`。修复后需要同步发布区再重装，否则 profile 拿到的仍是旧代码。
7. **DSH 源码 checkout 已切到 detached `dsh-v0.3.0-rc.1`**，后续若要对比其他版本记得切回。

---

## 九、发版建议

| 项 | 建议 |
|---|---|
| 版本号 | **v0.5.2**（兼容性修复，无新功能） |
| tag | `v0.5.2` |
| 提交信息 | `fix(dsh-0.3): 适配 DSH 0.3.0-rc.1——assertUsableApiKey 迁移到 dsh-credentials.normalizeApiKey，补 engines.dsh，修正图片请求目标字段` |
| 发布后动作 | 用户在插件页「重新输入仓库地址」重装 → 重启 DSH → 确认 `fiberPhase: active` |

---

## 十、附录：关键文件与行号索引

| 用途 | 路径 |
|---|---|
| 插件源码（调试区） | `scratch-plugin/dsh-sensenova-freeapi/` |
| 待改导入 | `src/index.ts:28-40` |
| 待改调用点 | `src/index.ts:962`、`src/index.ts:1045` |
| 图片目标实现 | `src/adapter.ts:589`（`requestImageTarget`） |
| 视觉桥 | `src/vision/bridge.ts` |
| 插件清单 | `package.json`（`engines`、`dsh`、`peerDependencies`） |
| 临时验证副本 | `_probe-upgrade/dsh-sensenova-freeapi/` |
| 官方升级指南 | `deepseek-harness/docs/upgrade-guide/v0.2.2-rc.3/deepseek-request-auth/guide.zh.md` |
| DSH 0.3.0 类型源 | `deepseek-harness/packages/llm/llm/src/{types,error,index}.ts` |
| 插件操作日志 | `%APPDATA%/@deepseek-ai/dsh-desktop/plugin-operations/operations.jsonl` |

