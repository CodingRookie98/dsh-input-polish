<p align="center">
  <img src="./icon.svg" width="96" height="96" alt="dsh-input-polish logo" />
</p>

<h1 align="center">dsh-input-polish</h1>

<p align="center"><em>dsh 输入框旁只有一个按钮：结合当前工作目录与最近对话，把草稿重写成一段更清晰的要求。</em></p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-4c1?style=flat-square" alt="MIT" />
  <img src="https://img.shields.io/badge/node-%3E%3D24.22.3-4c1?style=flat-square&logo=nodedotjs&logoColor=white" alt="node" />
  <img src="https://img.shields.io/badge/dsh-%5E0.4.0--rc.1-658EFF?style=flat-square" alt="dsh" />
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/powered_by_dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white" alt="powered by dsh" /></a>
</p>

<p align="center">
  <img src="https://skillicons.dev/icons?i=typescript,react,nodejs" alt="tech stack" />
</p>

<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-658EFF?style=flat-square" alt="English" /></a>
</p>

**一个 [dsh](https://github.com/deepseek-ai/deepseek-harness) web 插件：聊天输入框右侧只有一个「润色」按钮。** 它把草稿、会话活动工作目录的摘要（顶层加关键文件摘要）以及一段有界的真实最近 user/assistant 对话交给当前会话选定的模型（取不到时回落默认模型；也可在插件设置卡里为润色单独覆盖模型与推理强度），再用润色后的重写结果整稿替换草稿。本包是上游 [`@jayyuen66/dsh-dir-prep-organize`](https://github.com/JayYuen666/dsh-dir-prep-organize) v0.1.20（MIT）的精简 fork，只保留一键润色草稿这一条主链路。

## 它做什么

- 在 web 输入框右侧只加**一个控件**：单个「润色」按钮（槽位 `conversation.input.right`，注册 id `dsh-input-polish`，顺序 `99`）。没有下拉，也没有拆分用的 ▾。
  - 空闲时显示「润色」；请求在途时显示「润色中」；失败时闪现「失败」4 秒，原因写在 tooltip 里。
  - 请求在途、输入框正在提交（`phase !== "plain"`），或宿主没有提供 `setDraft` 写回接口时，按钮禁用；tooltip 会说明原因。
- 为空输入框加占位提示（`conversation.input.placeholder`），按当前界面语言提示可用 ✦ 一键润色。
- **润色**向当前会话模型发送一条仅请求态的 user 消息：目录摘要（文件名、大小与关键文本文件摘要；封顶 64 KiB）、有界的真实最近 user/assistant 轮次、固定草稿标题，最后是位于消息末尾的原样草稿；再用重写结果替换草稿。`context` 与 `model` 先作为就绪检查并行调用；`organize` 才真正发起模型调用。
- 只有会话、输入动作对象、`draftRev` 与输入阶段都保持不变时才写回。失败或过期的请求**绝不**碰草稿。
- 架构与信任边界见 [docs/DETAIL.zh.md](./docs/DETAIL.zh.md)。

## 安装

本 fork 仅通过 [GitHub Releases](https://github.com/CodingRookie98/dsh-input-polish/releases) 分发，不发布到 npm。

- **方式一（推荐）**：从 Releases 下载 `dsh-input-polish-0.2.2.tgz`，解压到本地目录后安装：

  ```sh
  dsh plugin --profile web add file:<解压目录>
  ```

- **方式二**：克隆本仓库后构建，再以本地路径安装：

  ```sh
  pnpm install
  pnpm run check
  dsh plugin --profile web add file:<仓库路径>
  ```

卸载：`dsh plugin --profile web remove dsh-input-polish`。

- 组合包补丁会插入 `- id: dsh-plugin-shared`（`@jayyuen66/dsh-plugin-shared`）与 `- id: dsh-input-polish`（`dsh-input-polish`）。**`dsh-plugin-shared` 必须保持开启**：停用后客户端会失去 shared 组件供应，下一次页面加载会报 `missed the module table`。
- **要求 Node.js `>=24.22.3`。** `engines.node` 是本包统一的下限；宿主能否启动仍由宿主自己的版本范围决定。
- **要求宿主 `dsh` 在 `0.4.0-rc.1` 这条宿主线上或更晚。** 宿主只读 `engines.dsh`（`^0.4.0-rc.1`）并单独裁决，预发布参与比较；被拒的宿主需要显式担责的授权 `dsh plugin --profile <p> allow-version <pkg>@<ver> --dsh-version <exact> --accept-risk`。支持窗口随宿主发布滚动。
- **随包发的内容**：`host.js`、`client.js`、`cordis.patch.yml`、`locale/`、`docs/`、`icon.svg`、`README.zh-CN.md`、`CHANGELOG.md` 与 `THIRD_PARTY_NOTICES.md`（另有 npm 总会附带的 `package.json`、`README.md` 与 `LICENSE`）。随包只发布润色运行期产物与文档。
- **fork 来源**：基于上游 `@jayyuen66/dsh-dir-prep-organize` v0.1.20，commit `029213d13deb273210481bb7ae60ccb7bba65682`（MIT，作者 JayYuen）。`LICENSE` 保留上游 MIT 声明；详见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。

### shared 版本钉版

本包依赖 [`@jayyuen66/dsh-plugin-shared`](https://github.com/JayYuen666/dsh-plugin-shared)（上游作者 JayYuen 维护的第三方 MIT 共享库，不是 DeepSeek 官方包；经工作区 catalog 精确声明为 `0.3.9`，锁文件解析版本为 `0.3.9`），运行期导入 `./client` 与 `./tool`。如果 profile 用 `overrides` 把 shared 钉得更低，宿主可能启动失败并报 `N entries did not activate` 或 `does not provide an export named ...`；请不要把最终解析到的版本钉低。升级 shared 必须显式修改 catalog/锁文件，再跑 `pnpm run check` 并在真实页面复核润色与模型设置卡。去运行时依赖（仅保留开发/构建期依赖）的预案、触发时机与实施清单见 [docs/DETAIL.zh.md](docs/DETAIL.zh.md#共享依赖边界与去运行时依赖预案)。

bundle 顺序同样重要：本包的 patch 插入 `dsh-plugin-shared` 行并声明依赖，因此这一行加载的就是本 bundle 导入的那份。多个 bundle 插入同一包名的行时，`dsh.profile.bundles` 里排在最前的那个决定加载哪份；profile 自己的 `cordis.patch.yml` 里写同一包名的行则加载 profile 的那份。请让该行最终解析到的版本与本包钉住的 `0.3.9` 一致。

## 确认它真的在工作

1. **输入框右边出现一个控件**，没有下拉或箭头。若没有出现，说明装配层没挂上：用 `dsh --profile web --dump-config` 查看 `dsh-input-polish` 层。注意 `--dump-config` **不是只读命令**——它会重写该 profile 的根装配文件——并且未匹配的 patch 目标只出现在 stderr，因此要分别读取 stdout 与 stderr。
2. **空输入框出现占位提示**。
3. **润色可用**：写一段草稿后按「润色」。成功即替换草稿；失败则草稿不动，按钮进入错误态 4 秒，tooltip 写明原因。
4. **可选模型设置卡出现在插件详情页**：选择「跟随当前会话模型」或某个可用模型与推理强度后保存。若该槽位未挂载，设置卡不显示，润色仍按默认行为工作；同样的覆盖也可写在 `settings.yaml` 或插件行的 `config:` 块（见下文**设置项**）。

## 它不提供什么

- **不注册任何模型工具。** 宿主半硬注入 `settings`，从不碰工具注册表。没有 `organize_text` 这类工具。
- **没有插件自建的 HTTP 路由。** 数据面是官方 Typert Remote 命名空间 `inputPolish` 的三个方法（`context`、`model`、`organize`），经宿主 `/api` 网关到达。认证、Host/DNS 重绑定/Origin 判据、签名浏览器会话 cookie 与 body 上限全归网关；本包不持有 CSRF token，也没有路由表。
- **不加 CLI 子命令。**
- **不提供独立用量面板或设置卡区块。** 观测数据留在宿主进程内存（有界 ring、按 provider/model 的累计计数、每次真实调用一行纯数值日志）；界面只在「润色」主键旁提供一枚信息图标：悬停显示上次读数摘要，点击展开最近一次成功调用的完整过程读数（思考首 token、正文首 token、总耗时、输入 tokens）。没有新增 Remote 方法、会话事件或持久存储。详见[用量与延迟观测](#用量与延迟观测)。
- **不提供润色与模型设置卡之外的界面。** 不注册其他控件、菜单、设置页面或额外的 Remote 方法；模型设置卡只出现在 bundle 配置槽位。
- **运行期不导入插件管理器。** 设置卡通过 `plugins.bundle.config` 槽位贡献；插件管理器（或该槽位）未挂载时设置卡自然缺席，润色仍沿用继承设置工作。
- **样式表由宿主 renderer 管理。** 构建经 `ModuleLoader` 元数据注册样式，客户端入口不再向 `document.head` 追加 `<style>` 元素。
- **不读任何环境变量**，也没有自己的出站请求。

它**确实**消费的东西：宿主 `settings` 服务（硬注入，缺它条目不会激活）、宿主 `llm.stream`、`agentDefaultModel`，以及 sessions / workingDirectory / agents / filesystem 服务；客户端使用 `configForms`、`slots`、`locale`、可选的 `plugins.bundle.config` 槽位，并经反射读取 `remote.models.catalog()`。

## 润色调用

| 面 | 事实 |
|---|---|
| 传输 | 宿主 `llm.stream`：一条**仅请求态**的 user 文本消息（无 `id`、无 `source`）加一段 `system` 规则块。每次真实润色调用都附加 `purpose: "input-polish"`，且**绝不**传真实 `sessionId`；宿主侧会话 id 只用于查 cwd、模型与最近对话 |
| 提示词布局 | `system` 只含固定规则与会话 cwd，逐字节不变。单条 user 消息顺序固定为：目录摘要 `<data>` 围栏（非空时）→ 最近对话 `<data>` 围栏（非空时）→ 宿主固定的草稿标题（至少有一块围栏时才出现）→ 原样草稿直至消息结尾。不可信的摘要与历史轮次先中和内嵌围栏标记再围栏隔离；草稿不 trim、不转义、不加围栏 |
| 调用归因 | `purpose: "input-polish"` 只是类型安全的辅助调用标记，不是缓存键；不引入运行时分支或重试。前缀字节稳定只是结构性条件，不承诺提供方缓存命中、费用节省或质量收益 |
| 模型 | `organize` 按顺序解析模型：完整的插件覆盖（`organizeProvider` + `organizeModel`）→ 会话活 Agent 的当前选择（`agent.model.current()`，旧宿主回落 `agent.options`）→ `agentDefaultModel.currentSelection()`。非空的 `organizeReasoningEffort` 覆盖推理强度；专用模型未填强度时使用该模型默认强度，不继承会话强度。provider/model 只配一半会得到明确错误，不静默回落。`model` Remote 在配置了完整覆盖时回报该覆盖，否则回报默认模型（并套用仅强度的覆盖），客户端用作就绪检查 |
| 草稿保护 | 只有会话 id、输入动作对象、`draftRev` 与输入阶段（`plain`）都没变时才写回。否则按钮提示「输入框内容已变化，润色结果未写回」，并保持草稿原样 |
| finish reason | 除 `stop` 之外（含缺少 finish 块）一律**失败**，绝不写回 |
| 超时 | `organizeTimeoutMs`（默认 120000 ms，volatile）是宿主侧 LLM 截止时间。客户端等待 `organize` 的时限为该值 + 5000 ms，并夹到 `[1, 2^31-1]` ms；`context` 与 `model` 预检各有固定的 125000 ms 客户端等待上限 |
| 摘要片段上限 | `maxSnippetBytes`（262144 = 256 KiB）按关键文件、全部摘要总量 2 MiB、`readConcurrency`（8，夹到 `[1, 64]`）按读并发。超过单文件上限或超出总量预算的文件整份跳过，并计入 `tooLarge` |
| 目录摘要上限 | 固定 `65536` UTF-8 字节（64 KiB），由 client 与 host 共享，不可配置。client 保留头部整行，超限时追加固定尾注（单行本身超限时按 UTF-8 安全取前缀；未超限逐字节不变）；host 在组装提示词前用同一 helper 幂等复裁。现有摘要片段上限与目录 `truncated` 提示保留。大目录靠后的文件可能装不下 |
| 最近对话预算 | 默认 `maxRecentTurns=8`（高水位条数 Hm）、`maxRecentTurnsBytes=32768`（32 KiB 高水位块硬上限 H，含固定标注与换行）、`maxRecentTurnBytes=8192`（8 KiB 单条规范化记录硬上限 C）。低水位目标 16 KiB / 4 条只在越过水位线且仍有足够非保护记录可删时达到；受保护锚点（最新真实记录、最新 user、最后 assistant）优先保留，因此仅剩锚点时可高于 16 KiB，但绝不超过 32 KiB。若锚点跨度本身超过 H，硬上限回退会删除锚点间非保护记录（必要时仅留最新记录与最后 assistant），最终仍 ≤ H。固定省略/裁剪标注计入 H 与 C；只截最近对话，草稿永不裁剪。三项中任一设为 `0` 即关闭最近对话块 |
| 边界而非无限载荷 | 草稿与模型重写永不截断。目录摘要封顶 64 KiB，最近对话受上方预算约束；摘要片段仍整份取舍。其余提示词增长仍可能超出模型上下文窗口，此时模型报错就是反馈；超过宿主网关 body 上限的载荷由网关拒绝 |

每次真实润色调用都附加 `purpose: "input-polish"`，绝不传真实 `sessionId`；purpose 仅作辅助调用归因，不是缓存键。稳定的提示词布局改善了提供方前缀缓存的结构条件，但不保证缓存命中、费用节省或质量收益——真实路由行为仍未验证。

## 用量与延迟观测

观测数据用于建立基线并在 UI 回显最近一次结果；不新增设置卡区块、Remote 方法、会话事件、token-meter/会话投影或持久存储，内存状态随重载或重启清空。

- **首字延迟口径。** `drainStreamResult` 从开始排流起计时（紧接 `llm.stream` 调用之后），到首个非空 delta：`firstReasoningDeltaMs` 对应首个 `reasoning-delta`，`firstTextDeltaMs` 对应首个正文 `text-delta`；空串 delta 不算，未见对应 delta 时不写该字段（不是 0）。二者与 `durationMs` 一样都是宿主本地时钟的毫秒数；`durationMs` 从调用开始观察到结算。
- **回执与 UI 读数。** `organize` 成功回执新增可选 `observation`：本次 `PolishUsageRecord`（与日志同形，仅数值/枚举字段，无正文与 sessionId；观察者缺席或旧宿主没有该字段）。客户端只读 `durationMs`、`firstTextDeltaMs`、`firstReasoningDeltaMs`、`promptTokens`，在「润色」主键旁显示一枚 info 信息图标（`details` / `summary`）：`title` 给出「上次润色：…」全句（悬停预览），`aria-label` 说明图标用途；点击展开弹层，显示「上次润色的过程信息」与各条完整读数（思考首 token / 正文首 token / 总耗时 / 输入 tokens）及口径脚注。图标默认收起，不占用模型选择器的横向空间；新一次点击开始即清空旧观测，失败不显示。
- **保存什么。** 仅保留最后 **50** 条已结算记录的有界 FIFO ring、按 provider/model 分组的累计计数（实际调用数、成功调用数、`coveredCalls`、`ΣcacheReadTokens`、`ΣpromptTokens`、不可用原因与 outcome 计数），以及每次真实调用一行以固定前缀 `[dsh-input-polish] polish-usage` 开头的结构化 JSON 日志。日志只含数值/枚举字段，绝不含草稿、最近对话、目录摘要、模型输出、错误正文、凭据或 sessionId。
- **严格口径。** 每次真实调用只在 `finally` 恰好结算一次，取 `finish` 前最后一条 `usage` 快照（覆盖而非累加）。`promptTokens` 只从精确来源推导（`totalTokens - outputTokens`，或总量缺失时显式 input/cache-read/cache-write 桶之和）；`cacheReadTokens` 必须显式存在。缺失值保持 `undefined`，绝不补 `0`：缺缓存读计数记为 `missing_cache_read`，不可用指标带上原因（`no_usage`、`invalid_usage`、`missing_cache_read`、`denominator_unavailable`、`inconsistent_total`、`zero_prompt`）而不是给出数字。
- **聚合与覆盖率。** 只聚合 `outcome=ok` 且指标可用的调用，按 token 加权计算 `ΣcacheReadTokens / ΣpromptTokens`（不是各次百分比的平均值），按 provider/model 同时披露 `coveredCalls`、`successfulCalls` 以及不可用原因与 outcome 计数。覆盖率不是已存字段，而是由 `coveredCalls / successfulCalls` 推导的比率；低于 100% 时只能描述可用样本。即便指标可用，比率也只是提供方/适配器上报的缓存读取占 prompt token 比例，不是真实 KV 命中率、节省金额或净收益。当前 pi-ai 等适配器可能丢弃值为 0 的缓存字段，导致可用样本存在正向选择偏差；不可用样本不计作 0。真实路由的缓存命中、节省与质量影响均未验证。

## 设置项

本插件仍向宿主登记页面策略 `configure({ auto: false })`，因此不会生成自动表单页；但会在插件详情页通过 `plugins.bundle.config` 槽位（key 为 `dsh-input-polish`）渲染一张小型**模型设置卡**。卡片从 `remote.models.catalog()` 列出可用模型，提供推理强度选择（选中专用模型时列该模型的强度，跟随会话模型时列出目录中所有强度），并以一次带 revision 的原子 `mutate` 保存三个覆盖字段。模型目录是可选能力：加载失败时卡片显示重试，并仍可切回「跟随当前会话模型」；仅部分 provider 失败时保留可用模型并显示部分失败提示。外部快照更新时保留用户正在编辑的字段，未触碰的字段 rebase 到新基线。设置卡只编辑三个覆盖字段；新增的三项最近对话预算字段是非 volatile 部署值，不在卡内。配置写在设置卡（仅三个覆盖字段）、`settings.yaml` 或插件行的 `config:` 块。设置命名空间与条目 id 都是 `dsh-input-polish`。

| 字段 | 默认值 | volatile | 说明 |
|---|---|---|---|
| `organizeTimeoutMs` | `120000` ms | 是 | 宿主侧 LLM 截止时间，每个请求现读并夹到 `[1, 2^31-1]` ms；客户端从实时快照推导请求超时。设置卡不编辑它，请写在 `settings.yaml` 或行配置 |
| `maxSnippetBytes` | `262144`（256 KiB） | 否 | 单个关键文件的摘要字节上限；`0` 表示跳过全部摘要 |
| `readConcurrency` | `8` | 否 | 有界读取并发度，夹到 `[1, 64]` |
| `maxRecentTurns` | `8` | 否 | 最近对话高水位条数 Hm（含受保护锚点）。不在设置卡编辑；三项最近对话预算任一设为 `0` 都会关闭最近对话块；正值夹到至少 `2` |
| `maxRecentTurnsBytes` | `32768`（32 KiB） | 否 | 最终最近对话块的高水位硬上限 H，按 UTF-8 字节计，含 role 前缀、换行与固定省略/裁剪标注；不是 token。不在卡内；`0` 关闭该块；正值夹到足以容纳两条最大记录加固定标注与换行开销 |
| `maxRecentTurnBytes` | `8192`（8 KiB） | 否 | 单条规范化记录（role 前缀 + 文本 + 行内固定裁剪标注）的硬上限 C；超限记录按 UTF-8 安全保留确定性头尾并以固定标注表示中间省略。不在卡内；`0` 关闭该块；正值夹到至少能容纳 role 前缀与固定裁剪标注 |
| `organizeProvider` | `""` | 是 | 可选插件级 provider 覆盖，必须与 `organizeModel` 成对设置 |
| `organizeModel` | `""` | 是 | 可选插件级模型覆盖；空串表示跟随当前会话模型 |
| `organizeReasoningEffort` | `""` | 是 | 可选推理强度覆盖；空串表示不覆盖。选择专用模型时使用该模型默认强度；未选专用模型时覆盖继承模型的强度 |

低水位由高水位派生（`L = floor(H / 2)`、`Lm = max(2, floor(Hm / 2))`，默认即 16 KiB / 4 条），不可配置；它只是越线后的目标而非保证。目录摘要上限是共享常量，不是配置项。

## 已知边界

- **按设计有界。** 草稿与模型重写永不截断，但提示词不再无限：目录摘要保头部整行、封顶固定 64 KiB（65,536 UTF-8 字节）并可追加固定尾注；最近对话遵循上表的滞回预算。硬上限回退可能删除受保护锚点之间的非保护记录；仅剩锚点时最近对话块可高于 16 KiB 低水位目标，但绝不超过 32 KiB。三项最近对话预算任一设为 `0` 即关闭该块。摘要片段仍只做整份取舍：超过单文件上限或 2 MiB 总量预算的文件计入 `tooLarge` 并略去。请谨慎设置 `maxSnippetBytes`：设成 `0` 会跳过所有摘要并全部计入 `tooLarge`。64 KiB 目录上限是独立、固定、可单独回退的取舍：大目录靠后的文件可能不出现在摘要中。
- **只有关键文本文件才有摘要。** 摘要覆盖代码/文档/配置扩展名（`.ts`、`.tsx`、`.js`、`.jsx`、`.mjs`、`.cjs`、`.py`、`.rs`、`.go`、`.java`、`.rb`、`.json`、`.toml`、`.md`、`.sql`、`.graphql`、`.proto`、`.css`、`.scss`、`.less`）。凭据类文件名（`credentials`、`secret`、`token`、`key`、`auth`、`password`、`passwd`、`account`、`.pem`、`.p12`、`.pfx`、`id_rsa`、`.env` 等）永不取摘要。其余文件只给名称与大小。
- **符号链接必须留在会话 cwd 内。** 关键文件读取会用 `fs.contains(cwd, target)` 复判；真实目标越出工作目录的文件会被跳过并计入 `escaped`（绝不读取）。读取失败的文件计入 `unreadable`。
- **写回只能是整稿替换。** 润色经 `setDraft` 替换草稿；没有光标插入、没有局部编辑，也没有请求过期时的回退。请求期间用户继续编辑、切换会话、输入动作对象更换或进入提交期，都会让结果作废。
- **润色对模型回答只能尽力而为。** finish reason 不是 `stop` 就整次失败；如果模型返回的是散文而不是重写结果，草稿会被那段散文替换——除非途中草稿或输入阶段变了，写回会被拒绝。
- **信任顺序。** system 提示只放固定规则与单行会话 cwd，不随摘要、历史或草稿改变，逐字节不变。单条 user 消息内先放不可信的 `<data>` 围栏数据——目录摘要在前、最近对话在后——数据内嵌入的围栏标记会先被中和；随后是宿主固定的草稿标题，最后是原样草稿（不 trim、不转义）直至消息结尾。最近对话只收真实 `user`/`model` 来源的文本轮次，不收框架注入的消息。
- **调用 purpose 与用量仅作诊断。** 每次调用都带 `purpose: "input-polish"` 且绝不传真实 `sessionId`；purpose 仅作辅助调用归因，不是缓存键。用量 ring 与计数只活在宿主内存中，重启即清空；数值日志行是唯一持久外部痕迹，按钮旁图标弹层里的读数只是最近一次结果。观测到的比率是带覆盖率的、提供方上报的缓存读取占比，不是保证的命中率或节省。

## 常见问题

| 症状 | 怎么回事 |
|---|---|
| 按了「润色」什么都没变 | 失败从不碰草稿；按钮错误态持续 4 秒，原因在 tooltip 里。常见成因：没有活动工作目录（`sessionId` 缺失或未知，且既没有活工作目录也没有 `header.cwd`）、没有模型选择、草稿为空、finish reason 不是 `stop`、撞上 `organizeTimeoutMs` 时限，或请求途中草稿/选择变了（结果被丢弃） |
| 按钮是禁用的 | 输入框正在提交（`phase !== "plain"`）、宿主没有给出 `setDraft` 写回接口，或已有请求在途。tooltip 会写明原因 |
| 按钮旁出现信息图标，悬停或点击后显示读数 | 这是最近一次成功润色的宿主侧观测：悬停显示摘要，点击信息图标展开「上次润色的过程信息」弹层（思考首 token、正文首 token、总耗时、输入 tokens 与口径脚注）。首 token 是开始排流到首个非空 `reasoning-delta` / `text-delta` 的毫秒数，总耗时是 `durationMs`（不含预检与前端往返），输入 tokens 是 `promptTokens`。默认收起，不挤压模型选择器；下一次点击开始就清空；旧宿主、观察者缺席或失败时不显示 |
| 模型报上下文溢出 | 草稿与重写永不截断，但目录摘要封顶 64 KiB、最近对话按预算有界；提示词其余部分仍可能超过模型窗口，此时模型报错仍是反馈。精简草稿、调大最近对话预算、调低 `maxSnippetBytes`，或减少目录中参与摘要的内容 |
| 模型看到的最近对话少了较早的轮次 | 最近对话有界：默认高水位 8 条 / 32 KiB，只有存在足够非保护记录可删时才会清到 16 KiB / 4 条的低水位目标，硬上限回退还可能删除受保护锚点之间的记录。固定省略/裁剪标注会标示被删减。可调 `maxRecentTurns`、`maxRecentTurnsBytes`、`maxRecentTurnBytes`；草稿永不裁剪 |
| 大目录里的文件没有出现在摘要中 | 发给模型的目录摘要封顶固定 64 KiB（65,536 UTF-8 字节）并保留头部整行，靠后的条目可能装不下。`context` 回执与摘要片段上限（`maxSnippetBytes`、总量 2 MiB）不变。可缩小工作目录范围；64 KiB 摘要上限固定且不可配置 |
| 某个关键文件没有摘要 | 它可能不是关键扩展名、文件名命中凭据模式、真实路径经符号链接越出 cwd（`escaped`）、读取失败（`unreadable`），或超过 `maxSnippetBytes` / 2 MiB 总量预算（`tooLarge`） |
| 润色成功但草稿没被替换 | 请求途中会话、草稿版本或输入阶段变了；结果被主动丢弃，以保护你后来写的草稿 |

## 开发

```sh
pnpm install
pnpm run build:client   # 打包 src/client-entry.ts → client.js
pnpm run build          # 打包 host.ts → host.js
pnpm run test           # vitest run --coverage（受测源码要求 100% 阈值）
pnpm run typecheck      # 四个工程配置的 tsc
pnpm run lint           # oxlint .
pnpm run fmt:check      # oxfmt --check
pnpm run check          # check:pre → build:client → build → test → check:post
pnpm run check:ci       # 同一条链去掉 check:post（CI 跑的就是这条）
node scripts/gates.mjs record --live  # 本地装配冒烟证据（真实启动宿主）
```

- `pnpm run check` 是完整的本地门禁链。`check:pre` 只跑源码门（类型检查、oxlint、markdownlint、SVG 校验、格式、依赖环、密钥等）；`check:post` 检查覆盖率与装配冒烟，其中装配证据需要真实宿主，在本地用 `record --live` 现场取证，所以 CI 走 `check:ci`。
- 测试覆盖宿主半（`test/host.test.ts`）、客户端半（`test/client.test.ts`）、Remote 契约（`test/input-polish-remote.test.ts`）、两份构建产物（`test/build-host.test.ts`、`test/build-client.test.ts`）、文档资源（`test/docs-assets.test.ts`）、发布清单（`test/publish-manifest.test.ts`）以及集成/e2e 层。
- `scripts/gates.mjs` 声明仓库门禁表（其中 `docsInclude: ["README.md", "README.zh-CN.md", "docs"]`）；`.gates/baseline.json` 是棘轮基线。
- 本机工具目录（`.agents/`、`.agent-teams/`）不参加覆盖率与发布面扫描；源码覆盖率阈值与发布断言不变。

## 反馈

本仓库是本地 fork，问题与建议请反馈给本仓库维护者。上游原插件见 [JayYuen666/dsh-dir-prep-organize](https://github.com/JayYuen666/dsh-dir-prep-organize)。

插件启动失败时，请附上 dsh 宿主版本、profile 安装形态和浏览器控制台原文。`missed the module table` 这一行尤其有用：它能说明 shared 客户端供应行有没有被物化。

## 致谢

本项目 fork 自 JayYuen 及贡献者维护的开源项目 [`dsh-dir-prep-organize`](https://github.com/JayYuen666/dsh-dir-prep-organize)（MIT License）。感谢上游作者与贡献者在原始润色流程、提示词设计和宿主集成上的工作；本 fork 的仅润色实现建立在这些工作之上。上游版权声明保留在 [`LICENSE`](./LICENSE)，依赖与上游归属记录见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。

## 许可

MIT。上游源码：[github.com/JayYuen666/dsh-dir-prep-organize](https://github.com/JayYuen666/dsh-dir-prep-organize)。上游 MIT 版权声明保留在 [`LICENSE`](./LICENSE)；归属与运行期依赖见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
