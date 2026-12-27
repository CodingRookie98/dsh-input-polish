# 输入框一键润色：设计细节

![能力图：输入框旁只有一个润色按钮，经 context、model、organize 三个 Remote 方法工作，带可选模型设置卡与写回保护校验。](images/capability-map.zh.svg)

![润色流程：点击后登记写回凭据，并行预检 context 与 model，目录摘要封顶 64 KiB、最近对话按预算有界；organize 按「围栏摘要 → 围栏最近对话 → 固定草稿标题 → 原样草稿」组装单条 user 消息，以 purpose input-polish 且不传真实 session id 调用 llm.stream；只有会话与草稿都没变时才写回。](images/organize-flow.zh.svg)

`dsh-input-polish` 是 [`@jayyuen66/dsh-dir-prep-organize`](https://github.com/JayYuen666/dsh-dir-prep-organize) v0.1.20（MIT）的仅润色 fork。安装、设置与命令见 [README.zh-CN.md](../README.zh-CN.md)；归属见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 与 [LICENSE](../LICENSE)。

## 界面表面

- **一个 dock 控件。** 客户端在 `conversation.input.right` 槽注册一个条目，id 为 `dsh-input-polish`，顺序 `99`，locale 命名空间为 `dsh-input-polish`。它渲染一个「润色」主按钮（`data-field="dpi-organize-btn"`，配 Tidy、Spin、Fail 三个图标）以及（有最近一次成功观测时）按钮旁的信息图标观测入口（`<details data-field="dpi-usage">` / `<summary data-field="dpi-usage-trigger">`，点击展开 `<span data-field="dpi-usage-panel">`）；没有其他控件。
- **空输入框占位提示。** 在 `conversation.input.placeholder` chain 槽注册，`select: () => true`，按当前语言显示指向 ✦ 一键润色的提示。
- **按钮状态。** 空闲显示「润色」；请求在途显示「润色中」并转圈；失败显示「失败」4 秒（`ERROR_FLASH_MS`）并换错误图标。tooltip 平时说明动作，失败时显示本地化原因。加载中、`phase !== "plain"` 或没有 `inputActions.setDraft` 时按钮禁用，tooltip 说明禁用原因。成功后若回执带可解析的 `observation`，按钮旁出现 info 信息图标：悬停看摘要，点击展开上次润色的完整过程（默认收起，下一次点击开始即清空，详细口径见「用量与延迟观测」）。
- **模型设置卡。** 宿主 `apply` 仍在注入了 `settings` 的子上下文中以 effect 注册 `settings.configure({ auto: false }, ctx.fiber)`，不会生成宿主自动表单页。客户端经 `src/settings-card.ts` 在 `plugins.bundle.config` 槽位（key `dsh-input-polish`）注册一张小型设置卡，只编辑三个可选覆盖字段：通过 `configForms.get("dsh-input-polish")` 的 `settingsStore` 缓存投影读取；经反射调用 `remote.models.catalog()` 获取模型目录（模型与推理强度选项）；变更字段以一次带 revision 的 `mutate` 原子保存。加载/重试/空目录及部分 provider 失败提示只影响卡片；外部快照更新时草稿只保留用户改过的字段，其余字段 rebase 到新基线；这些都不影响 dock 按钮；`organizeStore` 仍只投影 `organizeTimeoutMs`。
- **没有模型工具，没有插件路由。** 宿主半只注入 `settings` 并注册 Typert Remote 服务；客户端注入 `slots`、`configForms` 与 `locale`。`plugins.bundle.config` 槽位契约仅类型导入，模型目录经反射读取，因此插件管理器槽位或远端服务缺席时只是设置卡不显示或目录不可用，润色仍按继承配置工作。

## 三个 Remote 方法

宿主服务（`InputPolishRemoteService`）注册在命名空间 `inputPolish`。客户端在 `src/remote.ts` 里的 descriptor id 为 `dsh-input-polish#inputPolish/context`、`dsh-input-polish#inputPolish/model`、`dsh-input-polish#inputPolish/organize`，请求形状走 strict zod codec。成功回执是 `{ ok: true, ...字段 }`，失败回执是 `{ ok: false, error }`，错误文案由宿主文案字典本地化。请求经宿主 `/api` 网关分派，认证、Origin 检查、cookie 与 body 上限都归网关。

| 方法 | 请求 | 成功值 | 宿主做什么 |
|---|---|---|---|
| `context` | `{ sessionId: string }` | `{ cwd, truncated, skipped, entries }` | 解析会话 cwd，列目录并读取关键文件摘要。每个条目为 `{ name, isDir, sizeBytes, snippet? }`；`skipped` 含 `{ tooLarge, unreadable, deeper, unnamed, escaped }`（纯目录上下文里 `deeper` 与 `unnamed` 恒为 `0`） |
| `model` | `{ sessionId: string }` | `{ provider, model, reasoningEffort? }` | 配置了完整覆盖（`organizeProvider` + `organizeModel` + 可选 effort）时上报该覆盖；否则上报 `agentDefaultModel.currentSelection()` 并套用非空的仅强度覆盖。半配置返回 `{ ok: false, error: invalidModelOverride }`。客户端与 `context` 一起用作就绪预检；`sessionId` 可接受但不参与模型解析 |
| `organize` | `{ sessionId: string, prompt: string, entriesSummary: string }` | `{ content, observation? }` | 解析 cwd、有界的最近真实对话与生效模型（完整插件覆盖优先，否则会话活线再默认模型，并套用非空强度覆盖），对 `entriesSummary` 防御性复裁 64 KiB 目录摘要上限，再经 `runOrganize` 以 `purpose: "input-polish"` 且不传真实 `sessionId` 调用 `llm.stream`，返回去掉首尾空白的重写正文与此调用的 `observation`（结算记录，见下文；无观察者时为缺席） |

`context` 与 `organize` 都经 `sanitizeLimits` 统一处理既有部署值：`readConcurrency` 夹到 `[1, 64]`，`organizeTimeoutMs` 夹到 `[1, 2^31-1]`；`maxSnippetBytes` 原样保留，因为 `0` 是用户显式选择的「跳过全部摘要」。最近对话预算单独由 `sanitizeRecentTurnsBudget` 校验：`0` 保留禁用语义；正值把 `maxRecentTurns` 夹到至少 `2`、把 `maxRecentTurnBytes` 夹到至少能容纳 role 前缀与固定裁剪标注、把 `maxRecentTurnsBytes` 夹到至少 `2 × maxRecentTurnBytes` 加固定省略标注与换行开销（按当前字典实算），从而保证任意两条规范化受保护锚点都能装进硬上限。非法、非有限或负值由 schema 与运行时校验拒绝。缺少可选的 fs、sessions、workingDirectory、llm、默认模型或 agents 服务，或读取失败时，返回 `{ ok: false, error }` 而不是让插件崩溃。

## 端到端流程

1. **点击。** `handleOrganize` 先开始一张写回凭据；在 await 之前同步置位在途标记（挡住同一轮事件里的连点）并递增序号。空草稿会在任何模型调用之前被就绪检查拒绝。
2. **预检。** 客户端并行调用 `context(sessionId)` 与 `model(sessionId)`，每次固定最多等 `125000` ms。`assertOrganizeReady` 要求两个回执都是 `ok`、模型回执带 `provider` 与 `model`，且草稿非空白。
3. **组装。** 客户端把上下文回执格式化为 `entriesSummary`：cwd、文件与目录数量、目录名，以及每个文件的名称、大小和可选的摘要。`formatContextSummary` 在发包前按固定的 65,536 UTF-8 字节（64 KiB）封顶：保留头部整行，下一行会超限时追加固定尾注，不拆 UTF-8 序列或已保留的整行，未超限文本逐字节不变且幂等。随后调用 `organize({ sessionId, prompt, entriesSummary })`；客户端等待时限为 `organizeFetchTimeoutMs(organizeTimeoutMs)`——配置值加 `5000` ms 余量，夹到 `[1, 2^31-1]` ms，配置值不可用时回落 `120000` ms。
4. **宿主执行 organize。** 宿主解析 cwd，从 `session.deriveMessages()` 提取最近真实轮次并按最近对话预算规范化与裁剪，解析生效模型（完整插件覆盖优先，否则会话活线再默认模型；非空 `organizeReasoningEffort` 覆盖强度；专用模型未填强度时用其默认强度，不继承会话强度），对 `entriesSummary` 再用同一目录摘要 helper 复裁（对非客户端或旧客户端做纵深防御），并组装一条仅请求态的 user 消息——目录摘要围栏 → 最近对话围栏 → 固定草稿标题 → 原样草稿——加上逐字节稳定的 system 提示。调用 `llm.stream` 时附加 `purpose: "input-polish"` 且不传真实 `sessionId`。宿主定时器在 `organizeTimeoutMs` 到点时中止流。缺少 finish 块、finish reason 不是 `stop`、结果为空或超时中止都算失败。每次真实调用还会为进程内用量观测恰好结算一次，但不改变成功结果或错误文案；结算得到的记录在成功回执里以 `observation` 返回。
5. **写回与观测。** 客户端解析回执，失败映射为本地化错误；成功则调用 `writeBack.commit(content, ticket)`。commit 重新确认 `inputActions.setDraft` 存在、凭据未被作废、会话 id 与输入阶段（`plain`）仍然一致、实时 `draftRev` 仍等于凭据记录的版本，全部通过才调用 `setDraft(content)`。过期结果会抛出本地化的「输入框内容已变化，润色结果未写回」，草稿保持原样；按钮进入错误态 4 秒。成功回执的 `observation` 驱动按钮旁 info 图标与其过程弹层；新一次点击开始即清空旧观测。

## 上下文收集

- **工作目录。** 优先 `workingDirectory.get(session)`（`cd` 后的活目录）；缺席或为空时回落 `session.header.cwd`。两者都没有时，`context` 返回错误，`organize` 报告无法确定 cwd。
- **目录条目。** 对会话 cwd 执行 `fs.resolve` 与 `fs.listDir`，`context` 回执仍返回每个条目的名称、类型与大小，回执本身不设条目数上限。固定的 64 KiB 上限作用于之后发给模型的 `entriesSummary` 提示文本，不裁 `context` 列表本身。
- **关键文件。** 小写扩展名属于 `.ts`、`.tsx`、`.js`、`.jsx`、`.mjs`、`.cjs`、`.py`、`.rs`、`.go`、`.java`、`.rb`、`.json`、`.toml`、`.md`、`.sql`、`.graphql`、`.proto`、`.css`、`.scss`、`.less` 的文件才是摘要候选。文件名命中凭据类模式（`credential(s)`、`secret(s)`、`id_rsa`、`pem`、`p12`、`pfx`、`keystore`、`env`、`key(s)`、`token(s)`、`auth`、`passwd`、`password`、`account(s)`，按非字母数字边界或串首串尾匹配）时，在判断扩展名之前就跳过。
- **符号链接校验。** 候选文件只有经 `fs.contains(dirTarget, item.target)` 确认真实目标仍在 cwd 内才会读取；真实目标越出的文件绝不读取，并计入 `skipped.escaped`。
- **字节与并发。** 摘要文件必须有已知大小且不超过 `maxSnippetBytes`（默认 `262144` 字节），否则整份跳过并计入 `tooLarge`。读取使用有界并发 `readConcurrency`（默认 `8`，夹到 `[1, 64]`）。保留的摘要共享 `2 MiB` 总量预算；装不下的文件整份跳过并计入 `tooLarge`。读取失败计入 `unreadable`。正文会把 CRLF/CR 归一成 LF 并去掉首尾空白，绝不截半份。
- **摘要形状与 64 KiB 上限。** 宿主把每个条目的摘要与 `skipped` 计数一起返回，只要 `tooLarge + unreadable + escaped > 0` 就把 `truncated` 置为真。客户端据此生成 `entriesSummary` 文本（cwd、计数、目录名、每个文件的名称/大小/可选摘要）。client 发包前（`formatContextSummary`）与 host 在 `organizePayload` 中都会把该文本交给同一共享 64 KiB helper：按原顺序保留头部整行；下一行会超限时停止并追加固定尾注；单行本身超限时按 UTF-8 安全取前缀；尾注计入上限；动态省略数绝不写入文本；合规文本逐字节原样返回且函数幂等。现有摘要片段上限与目录 `truncated` 提示保留，可与新尾注并存。该上限是共享常量（不是配置字段），与最近对话预算相互独立。大目录靠后的文件可能不再出现在摘要中——这是明确接受、可独立回退的取舍。诊断统计可记录 `entriesSummaryBytes` 与 `entriesSummaryTruncated`。

## 最近对话

`extractRecentTurnRecords` 扫描 `session.deriveMessages()`，只保留真实对话轮次：role 为 `user` 且 `source.kind === "user"`，或 role 为 `assistant` 且 `source.kind === "model"`。只拼接 text block（沿用既有 join/trim 规则）；tool call、reasoning、图片、框架注入的 user 消息与 tool-result 消息都会跳过。每条真实消息形成一条规范化记录 `role + ": " + text`。草稿永远不属于最近对话。实际请求路径为 `extractRecentTurnRecords` → `resolveRecentTurns` → `budgetRecentTurns`（按上文的最近对话预算有界，并产出诊断统计）；`extractRecentTurns` 仅作为兼容导出的无界全量文本提取（测试用），不再用于实际请求。

- **默认值与配置。** `maxRecentTurns`（默认 `8`）是高水位条数 `Hm`；`maxRecentTurnsBytes`（默认 `32768`，32 KiB）是最终渲染块的高水位硬上限 `H`，按 UTF-8 字节计，含 role 前缀、换行与固定省略/裁剪标注（不是 token）；`maxRecentTurnBytes`（默认 `8192`，8 KiB）是单条规范化记录（role 前缀 + 文本 + 行内固定裁剪标注）的硬上限 `C`。三项都是非 volatile 部署值，不在模型设置卡编辑。任一项设为 `0` 即关闭最近对话块（整块省略）。低水位目标由高水位派生、不可配置：`L = floor(H / 2)`、`Lm = max(2, floor(Hm / 2))`，默认即 16 KiB 与 4 条。
- **单条上限。** 规范化记录超过 `C` UTF-8 字节时，确定性地保留约一半预算的头部与剩余预算的尾部，中间放固定行内裁剪标注（`sysRecentTurnTruncated`）；按 Unicode code point / UTF-8 边界切，不拆代理对或多字节序列，优先回退到附近换行。含 role 与标注的总字节不超过 `C`。只裁实际超限的记录，较短记录逐字节不变。
- **滞回与受保护锚点。** 窗口每次请求都从零确定性计算（不保存跨请求状态、边界或读时钟；并发、回放、重启行为一致，在 append-only 历史下与在线高低水位等价）。从空窗口开始，按从旧到新加入规范化记录。每当条数超过 `Hm`，或渲染块字节（发生淘汰时含固定省略标注与换行）超过 `H`，就从最旧端逐条弹出非保护记录，直到同时满足条数 ≤ `Lm` 且字节 ≤ `L`，或最旧端已是被保护锚点而无法继续弹出。受保护锚点为最新一条真实记录、最新 `user` 记录与最后一条 `assistant` 文本记录（去重后至多两条）。若弹出后窗口已不再超水位线、只因锚点挡住而仍高于低水位目标，就保留这个高于 `L`/`Lm` 的窗口——绝不为凑 16 KiB / 4 条删除锚点——但必须 ≤ `H` 且 ≤ `Hm`。因此低水位目标只有在越线后存在足够多非保护记录可删时才能达到；仅剩锚点时，默认档下两条近满额记录加固定标注本身就可能超过 16 KiB，但仍绝不得超过 32 KiB。
- **锚点本身装不下时的硬上限回退。** 若窗口仍超过 `H` 或 `Hm`——例如最新 `user` 与最后 `assistant` 之间夹了大量中间记录，前端淘汰被锚点挡住，而锚点跨度本身又超过 `H`——硬上限优先于锚点与中间记录的完整性：(1) 删除窗口内全部非保护记录，只保留受保护锚点（至多两条），被删条数计入 `omittedMessages` 与 `anchorTrimmedMessages`，并置 `hardCapTriggered=true`、`reason="hard-cap"`；已校验的预算保证锚点加固定省略标注与换行不超过 `H`。(2) 若仍超过 `H`（例如绕过校验或标注开销异常），进一步只保留“最新记录 + 最后 assistant 文本”（两者是同一条时只留一条；最新记录是 assistant 时只保留这条），丢弃其余全部记录。(3) 最终 fail-closed 兜底：只保留最新记录；若连这一条也超过 `H`（只可能来自未经校验的 `H`），返回空串。对任意已校验的非负整数 `H` 与任意长度历史，返回文本都不超过 `H` 个 UTF-8 字节。`H=0` 按上文直接禁用返回空串。
- **固定标注与记账。** 只要发生记录淘汰（正常头部弹出或硬上限删除），就在保留文本开头放固定通用标注 `sysRecentTurnsOmitted` 加换行。标注刻意使用通用措辞（“部分较早对话已省略”），因为硬上限可能删除锚点之间的记录，不能声称所有被删内容都在第一条保留记录之前。单条裁剪标注位于该记录行内，同样计入 `H` 与 `C`。省略数量、字节数、时间或当前草稿长度都不得写进模型可见文本，只进诊断统计与日志，否则每轮都会变化。保留记录的原字节与顺序逐字不变。正常路径只在越过高水位时压缩一次、之后只追加（头部稳定）；硬上限是病态情况下的一次性额外跳变，不承诺跨它的前缀连续。
- **统计与输出边界。** 预算在 `buildOrganizeUser` 之前处理原始记录并返回 `{ text, stats }`，绝不切最终加好围栏的 user 文本。builder 仍对返回文本统一 defuse 与围栏，因此历史里的伪标签或裁剪边界无法逃逸围栏；空串或禁用时 builder 自动省略整块。统计字段（`includedMessages`、`omittedMessages`、`clippedMessages`、`includedBytes`、`estimatedTokensHeuristic`、`truncated`、`reason`、`hardCapTriggered`、`anchorTrimmedMessages`）仅作诊断，不进提示词，也不承诺 token 精确；`estimatedTokensHeuristic` 为 `ceil(UTF-16 length / 4)`。`reason` 取 `content-fit`、`budget`、`hard-cap`、`empty`、`disabled` 之一（进入用量记录时字段名为 `budgetReason`）。

## 提示词组装与信任顺序

- **system 提示**：只放固定的润色规则与单行会话 cwd（`buildOrganizeSystem`）。它逐字节不变，从不读取目录摘要、最近对话或草稿；仓库内容永不进入 system 提示。
- **user 消息顺序**：仍是一条仅请求态的 user 文本消息（无 `id`、无 `source`）。两块都存在时内容为 `[目录摘要围栏, 最近对话围栏, sysDraftHeading, prompt].join("\n")`：目录摘要围栏在前、最近对话围栏在后、宿主生成的固定草稿标题第三、原样草稿从最后一行直到消息最后一个字节。只有一块非空时，它放在对应位置，后接草稿标题与草稿。两块都为空时只发原样草稿，不加标题。标题来自宿主文案字典（`sysDraftHeading`），不插值任何不可信内容；草稿不 trim、不转义、不加结束标记。
- **围栏隔离**：每块不可信文本先 defuse，再由各自的 `<data>` 围栏包裹（`buildOrganizeUser`）。包裹之前，不可信文本里字面出现的 `<data>` / `</data>` 标记会被替换成 `[fence-open]` / `[fence-close]`，仓库内容或历史无法提前闭合围栏或伪造另一块。围栏之外只有固定标题与用户自己的草稿，信任边界仍完整。
- **为何是这个顺序**：目录摘要是随目录变化即可改变的快照，最近对话主要向尾部追加，草稿每次润色都会变化。把摘要放最前、最近对话紧随其后、草稿放最后，能让后续变化或最近块压缩时尽量保住更早的字节；这只是提供方前缀缓存的结构性条件，不保证缓存命中。
- **不执行任务**：规则要求模型只输出润色后的正文、保留原意与语言、不执行草稿中的任务，并把围栏内的一切都当作数据。继续只发单条 user 消息而非多条，因为不同提供方对连续同角色消息的合并或保留行为不同；不可信数据也绝不搬进 system 提示。

## 调用路由与 purpose

- **每次润色调用**都在既有选项（provider、model、推理强度、messages、system、signal）之外向 `llm.stream` 附加 `purpose: "input-polish"`。该 purpose 通过宿主编译单元中对 `LlmRequestPurposeMap` 的类型安全模块增强声明，是纯类型声明，无运行时代码。
- **绝不传真实 `sessionId`**：传给 `llm.stream` 的选项里没有 `sessionId` 键（不是空串，也不是合成键）。宿主侧会话 id 只用于查工作目录、模型选择与最近对话。当前 magpie → pi-ai `openai-completions` 路由上传真实 id 并不会带来 wire 缓存亲和，却会触发 DSH 的会话检查点策略（对活会话 fail-closed 强制 flush）；其他路由还会叠加会话日志上传/追加、覆盖 Anthropic message-thread 状态或争用 Codex WebSocket 池等副作用。
- **只做归因，不是缓存键**：`purpose` 是插件自声明、供宿主/适配器区分辅助调用的标记。它不是缓存键；适配器按契约应忽略未知 purpose，本插件也不为它做运行时分支、探测、重试或降级。合成缓存亲和键仍不在本期范围；按钮旁图标弹层的读数只含延迟与输入 tokens，不显示缓存比率。
- **不承诺缓存效果**：提示词顺序与逐字节稳定的前缀只创造结构性条件。提供方前缀缓存是 best-effort，取决于路由、模型代际、最小可缓存长度、检测边界与回看滞后；Anthropic 的显式断点仍在 system 块与最后一条消息的末块，换草稿后只能回落到 system 块。单元测试只证明结构，不证明真实命中率、节省金额或润色质量。

## 用量与延迟观测

观测数据留在宿主进程内建立基线，并驱动「润色」主键旁的 info 图标弹层；不新增 Remote 方法、设置卡区块、会话事件或持久存储。`organize` 成功回执是 `{ ok: true, content, observation? }`，失败回执仍是 `{ ok: false, error }`；`observation` 只在结算返回记录时出现，不改变既有错误语义。

- **采集。** 只有真正走到 `llm.stream` 的调用才被观测（空草稿、未选模型或无 llm 的失败不结算）。流结果收集器记录 text-delta、reasoning-delta 与完成信号；遇到 `finish` 之前的每个 `usage` chunk 时，校验后浅拷贝为最新快照，替换旧值而绝不累加；`finish` 之后的 `usage` 被忽略并标记异常。只接受非负安全整数，未知字段丢弃；非法形状置 `invalidUsage`，不让 NaN、负数或字符串进入记录。`runOrganize` 在 `finally` 中恰好结算一次，覆盖流在产出 usage 后抛错、非 `stop` 终态（`max-tokens`、`error`、`aborted`、tool call）、空输出、缺失/非法 finish、宿主超时与调用方取消；原有结果或本地化错误不变。Sink 抛错被隔离（fail-open）。
- **首字延迟。** `drainStreamResult` 在开始排流时记起点（紧接 `llm.stream` 调用之后）。首个非空 `reasoning-delta` / `text-delta` 分别写入 `firstReasoningDeltaMs` / `firstTextDeltaMs`；空串 delta 不算、只记第一次，未见对应 delta 时字段缺席（不是 0），差值按宿主时钟毫秒并夹到 ≥0。`durationMs` 仍从 `observer.begin` 到 `finally` 结算；两个首字耗时从排流起点算，与 `durationMs` 的起点只差开始排流前的同步开销。失败的调用只要见过相应 delta 也保留这两个字段。
- **回执与 UI 读数。** 成功结算后 `runOrganize` 经观察句柄的 `record()` 取回本次记录，`organizePayload` 把它作为 `observation` 并入成功回执（自定义观察者或旧宿主可无 `record()`，此时无此字段）。客户端 `parseOrganizeResponse` 只从 `observation` 取非负安全整数的 `durationMs`、`firstTextDeltaMs`、`firstReasoningDeltaMs`、`promptTokens`；`durationMs` 不合法就整体丢弃。按钮旁渲染 `<details data-field="dpi-usage">` / `<summary data-field="dpi-usage-trigger">` 信息图标：`aria-label` 说明查看上次润色过程，`title` 是 `organizeUsageTitle` 的「上次润色：…」全句供悬停预览；点击 summary 展开 `<span data-field="dpi-usage-panel">`，内含「上次润色的过程信息」标题、各条可得读数（思考首 token / 正文首 token / 总耗时 / 输入 tokens）与口径脚注（首 token 从排流计时，总耗时不含预检与前端往返）。弹层默认收起，不占模型选择器的横向空间；新一次点击开始先清空旧观测（details 随之卸载），失败不显示。UI 不读取缓存比率、上下文预算统计或日志本身。
- **结算记录。** 每条记录包含 schema 版本（当前 2）、进程内递增 `callId`、`provider`、`model`、可选 `reasoningEffort`、`startedAt`、`durationMs`、可选 `firstReasoningDeltaMs`/`firstTextDeltaMs`、`outcome`（`ok`、`empty_result`、`finish_error`、`timeout`、`caller_aborted`、`missing_finish`、`invalid_finish`、`stream_threw`）、`finishSeen`、可选 `finishKind` 与失败码、`invalidUsage` 与 `anomalies: { usageAfterFinish, duplicateFinish }`、实际收到的原始 `usage` token、派生的 `promptTokens`/`cacheMetric`，以及最近对话预算统计（含 `budgetReason`）与可选 `entriesSummaryBytes`/`entriesSummaryTruncated`。只有 finish 为 `stop` 且最终文本非空时 `outcome=ok`。原始计数把缺失字段保留为 `undefined`——缺失绝不等于 `0`；未收到 usage 则 `usage` 为 undefined。失败终态仍保留原始 usage 供诊断，但绝不进入成功聚合。
- **严格口径。** 记 `U=inputTokens`、`O=outputTokens`、`R=cacheReadTokens`、`W=cacheWriteTokens`、`T=totalTokens`；`reasoningTokens` 是 `O` 的子集，不再重复扣除。`promptTokens`（`P`，未缓存输入 + 缓存读 + 缓存写）只有两种精确来源。(a) 若 `T` 存在，`P = T - O` 且必须 `> 0`；显式桶和 `K = U + (R ?? 0) + (W ?? 0)` 必须 `≤ P`；若 `R` 与 `W` 都显式存在，还必须 `K === P`，否则 `inconsistent_total`。`W` 缺失但 `T` 可用时不会因此否定分母（余量可作为未显式上报的桶）；`R` 存在而 `T` 与 `W` 都缺失时归 `denominator_unavailable`，绝不用 `U + R` 代替全分母。(b) 若 `T` 缺失但 `U`、`R`、`W` 全部显式，`P = U + R + W` 且必须 `> 0`。`O` 缺失/为 0 或 `T < O` 等归 `zero_prompt` 或其他不可用原因。分子 `R` 必须显式存在：缺 `R` 一律 `missing_cache_read`，绝不推断为 `0`；`R=0` 且 `P` 有效才是可用的 0 结果。`R > P` 或总账矛盾归 `inconsistent_total`。`cacheMetric` 为 `{ status: "available", numerator: R, denominator: P }` 或 `{ status: "unavailable", reason }`，`reason` 取 `no_usage`、`invalid_usage`、`missing_cache_read`、`denominator_unavailable`、`inconsistent_total`、`zero_prompt`。算例：`{U:800,O:200,R:200,W:0,T:1200}` → `P=1000`、20%；`{U:800,O:200,R:200,T:1200}` 缺 `W` → `P=1000`、20%；`{U:1000,O:200,T:1200}` 缺 `R` 与 `W` → 不可用（可能真为 0，也可能未上报），绝不是 0%。
- **含义与聚合。** `R / P ∈ [0,1]` 是提供方/适配器上报的缓存读取占 prompt token 比例，不是真实 KV 缓存命中率、节省金额或净收益；写缓存 token 是本次未命中读取的 prompt 部分，仍在分母内。只有 `outcome=ok` 且 `cacheMetric.status=available` 的已结算记录进入聚合。总体读数按 token 加权计算 `ΣR / ΣP`（不是各次百分比的平均值），按 provider/model 分组，同时给出 `actualCalls`、`successfulCalls`、`coveredCalls` 以及各不可用原因与 outcome 的计数。覆盖率不是已存字段，而是由 `coveredCalls / successfulCalls` 推导的比率；覆盖率低于 100% 时只能描述可用样本，不能称为整体命中率。当前 pi-ai 路由会丢弃值为 0 的缓存字段（只在大于 0 时输出 `cacheReadTokens`/`cacheWriteTokens`），因此冷调用或零命中样本表现为缺失，可用样本存在正向选择偏差；不可用样本绝不补 0。重载或重启会清空全部状态；真实路由行为、命中率与节省金额仍未验证。
- **承载与日志行。** 内存 monitor 在宿主进程内保存最后 **50** 条已结算记录的有界 FIFO ring，以及按 provider/model 的累计计数。每次实际结算的调用输出一行以固定前缀 `[dsh-input-polish] polish-usage` 开头的结构化 JSON 日志（例如 `[dsh-input-polish] polish-usage {...}`），只带数值/枚举字段：`callId`、`provider`、`model`、可选 `reasoningEffort`、`outcome`、可选 `finishKind`、`durationMs`、仅在有值时出现的 `firstReasoningDeltaMs`/`firstTextDeltaMs`、原始 token 计数、派生 `promptTokens`/`cacheMetric`、预算统计与可选摘要统计。日志绝不含草稿、最近对话文本、目录摘要、模型输出、错误正文、堆栈、凭据或 sessionId。新增 console 模板已登记到日志账本；输出失败不影响润色结果。
- **无持久化、无新增端点。** 不调用 `session.append`，不伪造 assistant 消息，不写会话事件，不接入 token-meter/会话投影，不写 JSONL 或数据库。Ring 与计数只在宿主内存中；UI 只读 `organize` 成功回执的 `observation` 并经按钮旁图标弹层显示最近一次观测，不新增 Remote 方法或设置卡区块；重载或重启后清空。

## 配置

设置命名空间与条目 id 都是 `dsh-input-polish`。Config schema 共九个字段：原有三项基础部署值（`organizeTimeoutMs`、`maxSnippetBytes`、`readConcurrency`）、三项非 volatile 最近对话预算（`maxRecentTurns`、`maxRecentTurnsBytes`、`maxRecentTurnBytes`）与三项可选模型覆盖。`configure({ auto: false })` 关闭宿主自动表单；插件详情页的自定义模型设置卡只编辑三个覆盖字段，并以带 revision 的原子操作保存。`ModelCatalog.failures` 在仍有可用模型时显示部分加载失败提示；所有 provider 都失败时进入错误/重试态。外部快照更新时，未触碰字段 rebase 到新基线，草稿只保留用户改过的字段。三项最近对话预算字段是卡外部署值；64 KiB 目录摘要上限是共享常量，不是 schema 字段。配置值也可来自 `settings.yaml` 或插件行的 `config:` 块。

| 字段 | 默认值 | volatile | 读取语义 |
|---|---|---|---|
| `organizeTimeoutMs` | `120000` ms | 是（`Schema.natural().default(120000).volatile()`） | 宿主侧 LLM 截止时间。宿主每个请求调用 `.get()` 并夹到 `[1, 2^31-1]`；客户端从 `configForms` 快照读取实时值以计算请求超时 |
| `maxSnippetBytes` | `262144` | 否 | 插件加载时读取；单文件摘要上限；`0` 表示跳过全部摘要 |
| `readConcurrency` | `8` | 否 | 插件加载时读取；使用前夹到 `[1, 64]` |
| `maxRecentTurns` | `8` | 否 | 按非 volatile 部署值读取；含受保护锚点的高水位条数 Hm。`0` 关闭最近对话块；正值夹到至少 `2` |
| `maxRecentTurnsBytes` | `32768` | 否 | 按非 volatile 部署值读取；渲染后最近对话块的高水位硬上限 H，按 UTF-8 字节计，含 role 前缀、换行与固定标注（不是 token）。`0` 关闭该块；正值夹到至少 `2 × maxRecentTurnBytes` 加固定省略标注与换行开销 |
| `maxRecentTurnBytes` | `8192` | 否 | 按非 volatile 部署值读取；单条规范化记录（role 前缀 + 文本 + 行内固定裁剪标注）的硬上限 C。`0` 关闭该块；正值夹到至少能容纳 role 前缀与固定裁剪标注 |
| `organizeProvider` | `""` | 是（`Schema.string().default("").volatile()`） | 可选 provider 覆盖；必须与 `organizeModel` 成对设置（半配置返回 `invalidModelOverride`） |
| `organizeModel` | `""` | 是（`Schema.string().default("").volatile()`） | 可选模型覆盖；空串表示跟随会话模型/默认模型链 |
| `organizeReasoningEffort` | `""` | 是（`Schema.string().default("").volatile()`） | 可选强度覆盖。专用模型未填强度时使用该模型默认强度；只覆盖强度时作用于继承模型；provider/model 半配置明确报错 |

## 写回保护细节

写回绑定（`src/input-writeback.ts` 中的 `useWriteBack`）用 ref 持有最新输入快照，因此 commit 读到的是最新值而不是点击时闭包里的旧值。凭据记录会话 id、`draftRev` 与输入动作对象；会话 id、动作对象或阶段变化以及组件卸载都会作废凭据；commit 还会独立复判会话 id、`phase === "plain"`、作废标记与实时 `draftRev`。`setDraft` 是本插件唯一会改动的输入状态。

## 刻意不再提供

本 fork 只提供润色主链路与模型设置卡：上文记录的单个按钮（含旁边的最近一次观测读数）、占位提示、三个 Remote 方法、九个配置字段，以及可选的 `plugins.bundle.config` 设置卡。不注册其他控件、设置页面、独立用量面板、额外 Remote 方法或持久指标存储。

## 共享依赖边界与去运行时依赖预案

### 当前边界

- `@jayyuen66/dsh-plugin-shared` 是上游作者 JayYuen（GitHub：JayYuen666）维护的第三方 MIT 共享库，不是 DeepSeek 官方包；本包当前在运行期与开发/构建期都依赖它。
- 运行期宿主：`host.ts` 从 `@jayyuen66/dsh-plugin-shared/tool` 导入 10 个 helper（locale、数值夹位、记录守卫、工作目录判断、错误文案、实例锁、Remote 标记等）；构建后的 `host.js` 直接导入 7 个 `internal/tool/*` 模块。
- 运行期客户端：`src/client-entry.ts`、`src/settings-card.ts`、`src/remote.ts`、`src/model-catalog.ts`、`src/client-timeouts.ts` 从 `@jayyuen66/dsh-plugin-shared/client` 导入 helper 及设置卡 UI 组件（`CardForm`、`FieldTwoCol`、`SaveBar`、`Section`、`SelectField` 等）。
- 装配：`cordis.patch.yml` 插入 `dsh-plugin-shared` 供应行，`package.json` 的 `dsh.client.external` 声明 `@jayyuen66/dsh-plugin-shared/client`；DSH 插件管理器因此显示独立的 shared 条目。
- 开发/构建期：`build-client.mjs`、`build-host.mjs` 的构建库，`scripts/gates.mjs` 的 gates CLI，以及 `oxlint.config.ts`、`oxfmt.config.ts`、`vitest.config.ts`、`tsconfig*.json` 的配置预设都来自 shared。
- 版本约束：`pnpm-workspace.yaml` 的 catalog 精确钉 `0.3.9`，`pnpm-lock.yaml` 解析版本与 integrity 锁定 `0.3.9`。升级 shared 必须显式改 catalog/锁文件，再跑 `pnpm run check` 并在真实页面验证润色（成功写回、改稿/失败/超时不写回）与模型设置卡（目录加载、保存、恢复）。

### 方案二：去运行时依赖（仅保留开发/构建期依赖）

**目标**：`host.js` / `client.js` 在运行期不再引用 `@jayyuen66/dsh-plugin-shared`；`cordis.patch.yml` 移除 `dsh-plugin-shared` 供应行，插件管理器不再显示该条目；shared 只保留在 `devDependencies`，继续服务 build/test/gates/配置预设。shared 本体不整套复制进仓库。

#### 触发时机（满足任一事件才启动方案二）

1. DSH/profile 因 shared 供应行产生实际加载或冲突问题，例如 `missed the module table`、多个 bundle 争用同名的 `dsh-plugin-shared` 行、目标 profile 无法解析该共享包。
2. 本 fork 需要自包含的运行期依赖或明确禁止第三方运行期插件（合规、审计、发布要求），或要在无法解析 shared 供应行的 DSH 环境中安装。
3. 上游 shared 出现无法接受的破坏性变更、停止维护、安全或许可问题，而本 fork 因 DSH 宿主升级又必须升级 shared，无法继续锁定当前版本。
4. 需要修改设置卡 UI 或运行期行为，但被 shared 组件/helper API 阻塞，且自行持有的收益高于改造成本。

#### 前置条件（执行前必须全部满足）

1. 触发事件有具体记录（issue、会话或失败日志），并取得维护者/用户对本次运行时改造与目标版本号的明确批准。
2. 起点干净且 `pnpm run check` 退出码 0；从独立分支/提交开始，可整体回退。
3. 有可用的真实 DSH web 页面与 profile 做端到端验收，至少覆盖：单按钮润色成功写回、改稿/失败/超时不写回、模型设置卡目录加载/保存/恢复。
4. 若复制或改写 shared 的 MIT 代码，保留 JayYuen 的版权与许可声明并更新 `THIRD_PARTY_NOTICES.md` 与 `LICENSE` 的归属；若自行重写，则不得引入新的运行期依赖。
5. 明确本次变更的版本策略（建议 minor 或新 fork 版本），并同步 `CHANGELOG.md`。

#### 实施清单（触发后按序执行）

1. 内联或重写运行时 helper：宿主侧 locale/number/record/session-cwd/errors/instance-lock/remote-marker，客户端侧 `errorText`/`isRecord`/`raceTimeout`/`clampInt`/`parseOrThrow`/`remoteMounterOf`/`remoteServiceKey` 及所需类型；补单元测试覆盖 `claimInstance` 双路径装载、locale 回退、数值夹位、错误文案等行为。
2. 用仓内 React 组件替换设置卡共享 UI（`CardForm`、`FieldTwoCol`、`SaveBar`、`Section`、`SelectField`、`SelectOption`）；沿用 `src/client-styles.ts` 与 DSH 主题 token，保持加载/重试/部分失败/保存/恢复和键盘可访问性一致。
3. 修改装配：`cordis.patch.yml` 只保留 `dsh-input-polish` 条目；`package.json` 把 shared 从 `dependencies` 移到 `devDependencies`（保持 `catalog:`），从 `dsh.client.external` 移除 `@jayyuen66/dsh-plugin-shared/client`；`build-client.mjs` 的 `CLIENT_EXTERNALS` 同步移除 shared；确认 `host.js` 不再产生 shared 外部导入。
4. 更新测试与门禁：调整 `test/client.test.ts`（`SHARED_SUPPLIER_ID`/供应行夹具）、`test/integration/client-bundle.test.ts`、`test/publish-manifest.test.ts`、`test/build-host.test.ts` 等断言；新增负向断言——`host.js`/`client.js` 无 shared 裸说明符、`cordis.patch.yml` 无 shared 行、`package.json` 运行期依赖无 shared。保留 shared 作为 devDependency 供 build/test/gates 使用，不删除开发工具链。
5. 验证：`pnpm run build:client`、`pnpm run build`、`pnpm run test`、`pnpm run check` 全部退出码 0；真实 DSH 页面确认插件管理器只显示 `dsh-input-polish` 条目、单按钮润色与模型设置卡行为与改造前一致；用 `npm pack --dry-run --json --ignore-scripts` 确认运行期依赖/产物不再需要 shared。
6. 收尾：更新 README 中英文、本文件、`CHANGELOG.md`、`THIRD_PARTY_NOTICES.md`，记录决策与验证证据，提交并保留回滚点。

**不触发的情况**：shared 发布 0.3.x 补丁或 DSH 发布新版本，但当前钉住的 `0.3.9` 仍能通过 `pnpm run check` 与真实页面验证时，只维持精确钉版并验证，不执行方案二。方案二不是 `0.2.0` 的阻塞待办。

## 来源与许可

基于 `@jayyuen66/dsh-dir-prep-organize` v0.1.20，commit `029213d13deb273210481bb7ae60ccb7bba65682`，作者 JayYuen，以 MIT 发布；感谢 JayYuen 与上游贡献者的原始实现。上游 MIT 声明保留在 [`LICENSE`](../LICENSE)。[`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) 记录上游归属与运行期依赖。
