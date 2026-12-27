// dsh-input-polish host 半：对话输入框「润色」按钮的后端。
//
// 架构：Client 半（src/client-entry.ts）经官方 Typert Remote 的 `inputPolish`
// 命名空间调用本文件的三个方法。认证、Host/DNS 重绑定/Origin 判据与 body 上限由
// 宿主 `/api` 网关承担，本包不注册 HTTP 路由。
//
// 三个方法：
//   context({ sessionId })                      目录上下文（文件名+大小+关键文件摘要）
//   model({ sessionId })                        当前默认模型（provider/model/effort）
//   organize({ sessionId, prompt, … })          用该模型润色草稿（入参 `prompt`，LLM 流式聚合）
//
// 文案双语：本文件产出的固定文案（面向模型的规则、面向用户的回执）集中在
// src/host-messages.ts，按官方 locale 插件的偏好现读取表（见 apply 的 localeMessages）；
// 纯函数一律以字典为**入参**、不读设置。console.* 日志与注释不随界面语言切换，故留中文。
//
// 数据源（全部 ctx.get 可选读取，缺服务时读取方法报 error 而非炸插件）：
//   sessions.get(sessionId).header.cwd   会话 cwd（目录源，用户定下）
//   workingDirectory.get(session)        会话活目录（cd 后优先于创建期 header.cwd）
//   fs.resolve/listDir/readText/contains 目录枚举与关键文件首段
//   agentDefaultModel.currentSelection   当前默认模型（composer 选择落此处）
//   llm.stream                           模型调用（GenerateOptions 契约）
//
// 目录粒度：文件名+大小+关键文本文件全文。条目数不设上限（上下文完整性优先），
// 但**单个文件按字节上限整份跳过**：readWholeText 在 harness 侧无上限，一个顶层
// 巨型 .md/.json 就能撑爆响应并把半份内容当"全量摘要"回投，宁可少喂一条并如实
// 计数，也不会静默拖垮整个读取过程。摘要读取一律走有界并发（fd 打满时 EMFILE 会让
// 片段被静默丢掉而仍报 ok:true）。
// 失败语义（用户定下）：读取方法返回 {ok:false,error}，Client 显示错误。
// 传输层已交给官方 Typert Remote：认证、body 上限与方法分派由宿主 /api 网关负责，
// 本文件不再解析请求体，也没有自建的信任检查或 CSRF 令牌。
//
// 配置（**隐式注册**）
// 宿主移除了 settings.register/get/installSection：命名空间 = 本包 cordis.patch.yml 里的
// 裸条目 id（dsh-input-polish），可编辑字段 = 下面 Config 上标了 `.volatile()` 的字段。
// 一个 volatile 字段都没有的条目会被宿主 describe() 整条跳过
// （packages/settings/settings/src/index.ts），写入则抛 `has no volatile fields`，
// 所以「哪些项出现在设置面上」由 schema 自己决定（test/host.test.ts 用宿主同一判据回看）。
// 逐字段落到 `.default(...)`：organizeTimeoutMs 标 volatile（客户端 fetch 超时与它同源，
// 见 configSchema 上方注释）；maxSnippetBytes 与 readConcurrency 是 host 侧部署假定值。
// host 侧只用 settings 的 configure（声明页面策略、别让宿主生成自动表单页）与
// describe（跨命名空间现读官方 locale 插件的语言偏好）。配置值本身由 cordis 在校验
// 过 Config schema 之后按 volatile 引用交进 apply，取当前值一律 config.<field>.get()——
// 「存量配置坏一段」在装载期就抛、由宿主报装配失败，插件侧不再有可兜的那条 try/catch。

import Schema from "@deepseek-ai/schemastery";
import type { Context, Volatile } from "@deepseek-ai/cordis";
// 值导入：`brandString` 是官方类型品牌（`Branded<B>`）唯一的合法构造口（用在哪两位上见下面 SessionsService 的
// 注释）。它是恒等函数，且 dsh-brand 自述「不拥有任何具体域值，也不保留任何运行时身份或可变
// 状态，独立安装的副本产出可互换的值」——据此把它落 peerDependencies（并在 devDependencies
// 里同版再写一份供本仓编译与测试）、产物里留着裸说明符。只放 devDependencies 会让 rolldown 把函数体
// 内联进 host.js，等于每包各持一份官方实现；写进 dependencies 更糟——消费方的 profile 是 hoisted
// 安装且 autoInstallPeers: false，它会在 profile 的 node_modules 依赖树里物化成**第二份真实目录**，与宿主进程已加载的那份
// 并存，见 test/publish-manifest.test.ts 的那条门禁。与 danger-guard 的 `brandNumber`、
// session-rescue 的 `brandString` 同一处、同一理由。
import { brandString } from "@deepseek-ai/dsh-brand";
import type { FsDirEntry, FileSystem } from "@deepseek-ai/dsh-fs";
import type {
  GenerateOptions,
  LlmRuntime,
  Message,
  ReasoningEffortId,
  RequestUserInput,
  StreamChunk,
} from "@deepseek-ai/dsh-llm";
import type { SessionHeader, SessionId } from "@deepseek-ai/dsh-session";
import type { SettingsForms } from "@deepseek-ai/dsh-settings";
import { TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
// host 侧文案语言跟官方 locale 插件的偏好同源：读它拥有的 settings 命名空间（未注册即中文）。
// 字典本身在 src/host-messages.ts（纯数据），本文件只负责取表与注入。
import {
  LOCALE_SETTINGS_NAMESPACE,
  messagesFor,
  resolveLocalePreference,
  clampInt,
  hasMethods,
  isRecord,
  isWorkingDirectoryService,
  type WorkingDirectoryFace,
  type WorkingDirectoryService,
  errorText,
  claimInstance,
  markRemote,
} from "@jayyuen66/dsh-plugin-shared/tool";
import { HOST_MESSAGES } from "./src/host-messages.ts";
import type { HostMessages } from "./src/host-messages.ts";
import {
  budgetRecentTurns,
  CONTEXT_SUMMARY_TRUNCATION_NOTE,
  DEFAULT_RECENT_TURNS_BUDGET,
  limitContextSummary,
  minimumRecentTurnBytes,
  minimumRecentTurnsBlockBytes,
  type RecentTurnRecord,
  type RecentTurnsBudget,
  type RecentTurnsMarkers,
  type RecentTurnsStats,
} from "./src/context-budget.ts";
import {
  drainStreamResult,
  finishFailureCode,
  UsageMonitor,
  type DrainResult,
  type PolishContextStats,
  type PolishOutcome,
  type PolishStreamObservation,
  type PolishUsageObservation,
  type PolishUsageObserver,
  type PolishUsageRecord,
  type PolishUsageSettlement,
} from "./src/usage-record.ts";

export type { RecentTurnsBudget } from "./src/context-budget.ts";

// 本插件自声明的辅助调用 purpose：仅用于路由/观测归因，不携带真实 sessionId。
declare module "@deepseek-ai/dsh-llm/types" {
  interface LlmRequestPurposeMap {
    "input-polish": true;
  }
}
// 双路径装载的自保：dshmarket 运行期热装时会在 `<profile>/.dsh-market/` 下造一棵它自己的
// Include 子树（条目 id 形如 `mkt-<包>`），把同一份 host.js 再挂一次；而 profile 的
// `dsh.profile.bundles` 那条 bundle 行仍会被宿主按 patch 重新组装。于是同一个进程里
// `apply` 跑两遍，第二次的注册面（这里是 Typert Remote 的「构造即注册」）撞「同名已注册」
// 而抛，那条 fiber 落 failed —— 用户在插件页看到「启动失败」。抢这把锁把第二遍挡在
// 注册面之外；锁随在册那一份的 fiber 卸载自动释放，所以后续装配仍能抢到。
// 本模块已收进 shared，各插件仓不再各留一份副本；判据与取舍见它的头注释。

/** 本包送进 `llm.stream({ messages })` 的润色请求帧是 **request-only 输入**：它从不落
 *  任何持久消息位（`runOrganize` 只回 `{ content }`，读取方法也不把帧身份回传给卡片），所以
 *  它既不需要 `id` 也不带 `source`——证据三条：
 *  1. installed `@deepseek-ai/dsh-llm/lib/types/types.d.ts` 的 `RequestUserInput`
 *     把两处都标成 `?: never`（`readonly id?: never` / `readonly source?: never`），
 *     `GenerateOptions.messages` 收的是 `RequestMessage[] = Message | RequestUserInput`
 *     （`GenerateOptions` 的字段注记 "a hand-built one-shot may include identity-free user
 *     inputs"）；
 *  2. 持久那半边 `Message` 要的 `source.kind` 必须是**已声明**进 `MessageSourceMap` 的
 *     kind（installed `dsh-llm/lib/types/message.d.ts`），本包自造的 kind 不在其中——
 *     旧代码同时带上 `id` 与该 kind，造的正是宿主没有的第三种形状；
 *  3. 宿主的持久化归属策略是「request-only 输入不需要持久身份」：把一次性提示构造成
 *     Session 消息只会给 source 联合类型平白增加分支（"Request-only prompts need no
 *     durable identity, but constructing them as Session messages adds unnecessary source
 *     alternatives to that union."）。
 *  故旧的 `ORGANIZE_SOURCE_KIND` 常量（连同只被它和帧 id 用到的 `PLUGIN_NAME`）一并撤下。
 *  本包没有读回侧需要它：`extractRecentTurns` 只认真人 `kind === 'user'` 与模型
 *  `kind === 'model'`，从不按本包 kind 去重或断链，所以删除它不牵动任何 dedupe 配对。
 *  同款 request-only 先例：harness `packages/compaction/compaction-basic/src/summarizer.ts`。 */
/** 关键文本扩展名（这些文件取首段摘要）。仅代码/文档/结构配置文件；
 *  yaml/env 等敏感配置不取摘要（凭据泄露风险，实测 .credentials.yaml 被带出）。 */
const KEY_EXT = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".rb",
  ".json",
  ".toml",
  ".md",
  ".sql",
  ".graphql",
  ".proto",
  ".css",
  ".scss",
  ".less",
]);
/** 文件名命中即跳过摘要的模式（凭据/密钥类，大小写不敏感）。
 *
 * 为什么不是朴素子串表：子串匹配把两类错误混在一起，而它们的代价完全不对等。漏匹配
 * （`api-keys.json`、`token.json`、`auth.json`）= 凭据全文进 system prompt 发给第三方
 * 模型；过度匹配（`monkey.js`、`AUTHORS.md`）= 一份正常文档凭空消失。前者是安全事故，
 * 后者是使用摩擦——但过度匹配会让排查变得莫名其妙，所以这里按**分隔符边界**收：
 * 命中词的前后必须是串首串尾或非字母数字字符，于是 `api-keys.json`/`api_key.json`/
 * `db-password.json` 命中，而 `monkey.js`（key 前是 n）、`AUTHORS.md`（auth 后是 o）不命中。
 * 复数形式一并收进来：`tokens.json`、`accounts.json` 是真实存在的凭据文件名。 */
const SECRET_PATTERN =
  /(?:^|[^a-z0-9])(?:credentials?|secrets?|id_rsa|pem|p12|pfx|keystore|env|keys?|tokens?|auth|passwd|password|accounts?)(?:[^a-z0-9]|$)/u;
/** LLM 润色超时。 */
/** schema .default() 的唯一来源（host 消费走 config 字段，不再直读常量）。 */
const ORGANIZE_TIMEOUT_MS = 120_000;
/** 单个关键文件的摘要字节上限。harness 的 readWholeText 无上限，超限文件整份
 *  跳过（不截半份——半份摘要会以"全量"的名义喂给模型，比没有更误导），
 *  并计入 skipped.tooLarge 回报。 */
const MAX_SNIPPET_BYTES = 256 * 1024;
/** 单次润色带进模型的全部摘要的**总量**上限。
 *
 *  为什么需要总量而单文件上限不够：`maxSnippetBytes` 只管每个文件，而条目数不设上界
 *  （用户定下）。于是 client 把所有摘要拼成 `entriesSummary` 原样回投 organize，请求
 *  仍要过宿主 /api 网关的请求体上限，摘要一多就顶得过它，结果是 context 读取方法成功、
 *  UI 正常列出文件树，用户点「润色」才在网关处失败。这里给总量封顶，让「context 成功」
 *  不再意味着「organize 必然失败」。留足余量：JSON 转义与 client 侧的拼接还会再放大一截。 */
const MAX_CONTEXT_TOTAL_BYTES = 2 * 1024 * 1024;
/** 文件读取并发上限：Promise.all 一次铺开会在关键文件多时打满 fd，EMFILE 抛错被
 *  单文件 catch 吞掉 → 摘要静默丢失而仍报 ok:true。 */
const READ_CONCURRENCY = 8;
/** `readConcurrency` 的上界。再往上只是更快撞上 fd 上限——而那正是这个字段存在的
 *  理由；schema 的 `natural()` 无上界，所以上界只能在这里补。 */
const MAX_READ_CONCURRENCY = 64;
/** Node `setTimeout` 的延时上限（2^31-1 ms）。** 超过它 V8 会打一条
 *  TimeoutOverflowWarning 然后把延时静默夹成 1 ms**——于是「把超时调大」这个配置意图
 *  被反转成「立刻失败」，且只在 stderr 留一行警告。`Schema.natural()` 不挡这个值。 */
const MAX_TIMER_MS = 2_147_483_647;

// ── host 用到的宿主服务（全部绑官方声明，不再本地镜像）────────────────────────────
// 这一族此前是「按源码逐字段核对的最小 interface」——本包当时不声明 @deepseek-ai/dsh-fs /
// dsh-llm / dsh-session 依赖，只能照抄。照抄的代价在这批里最重的一处是 `FsTarget.targetKey`：
// 官方它是带 `brand` 的串类型 `FsTargetKey = Branded<'FsTargetKey'>`（installed
// @deepseek-ai/dsh-fs/lib/types/types.d.ts），抄成裸 `string` 之后品牌信息在
// 整条 stream/摘要链上永久丢失（编译器不再拦得住"拿错 targetKey"）。现在本包声明这些官方包为
// devDependency（type-only，运行时仍由 ctx 注入），每个服务都改成官方成员的 `Pick` 投影：
// 入参、返回、可选性、`brand` 一律由官方交出，上游改名/加必填位即在此编译不过。

// 下列形状全部 **export**：测试注入的假服务必须是这些形状的合法实现（而非
// `as never` / `as unknown as X` 绕过），类型上同样参与回归锁定。
/** 目标的官方形状直接 re-export（`targetKey` 就此带官方 `FsTargetKey` 的 `brand`，不再降级成 string）。 */
export type { FsDirEntry, FsTarget } from "@deepseek-ai/dsh-fs";

/**
 * 官方 `FileSystem`（installed @deepseek-ai/dsh-fs/lib/types/index.d.ts，cordis `Service`
 * 子类 → 名义比较）的方法子集投影：本包用 `resolve` / `listDir` / `readText` / `contains`。
 * 旧镜像漏抄了官方那几位的可选 `signal?: AbortSignal` 形参（抄本里没有的形参在 TS 里是
 * "少收一个参数"，调用点不会报错，但真实宿主多一档取消语义）；投影之后它回到官方形状。
 *
 * 关键文件摘要的字节上限来自 `listDir` 条目自带的 `size`（未知大小即整份跳过，见
 * readSnippetBounded），读取侧不额外 stat。
 */
export type FsService = Pick<FileSystem, "resolve" | "listDir" | "readText" | "contains">;

/**
 * 本包从会话消息历史里读到的类型 = **官方 `Message` 的键名投影**（installed
 * @deepseek-ai/dsh-llm/lib/types/message.d.ts `MessageBase` 与各变体的 `role`），
 * 三位各自取到"本包能凭运行时守卫负责的那一档"：
 * - `role` 就此是官方 `Message['role']` 的字面量联合（上游加/改角色即在此编译不过，
 *   下面 `role === "user" || role === "assistant"` 的判定跟着动）。
 * - `content` 官方是 `readonly ContentBlock[]`（message.d.ts），但本包的职责是
 *   **逐块自证**：只认 `type==='text'` 且 `text` 是字符串的块（`isTextBlock`），其余
 *   （tool-call / reasoning / image / 宿主新版本才有的块）一律跳过。这里留 `unknown`
 *   不是"抹平官方形状"，而是本包**不假设交付**：`Array.isArray(msg.content)` 那道判据
 *   断言的正是"交来的可能根本不是数组"，test/host.test.ts 的「坏形状」用例钉的就是
 *   非数组 content（字符串）与数组里的裸字符串/null 项。把值域收成官方联合等于宣称
 *   "块形状可信"，那几条用例便无法表达，而为了过类型删用例是本仓红线。
 * - `source.kind` 官方是 `MessageSourceMap` 的值联合（installed message.d.ts 只有
 *   `user`/`model`/`tool`/`system-prompt`，宿主安装里另有 `model-selection` 一枚由
 *   dsh-agent 自己 merge）。**本包要读的恰是这张表里没有的 kind**：真人过滤之外的
 *   `agent-instructions` / `skill-catalog` / `memory-recall-step` / `plugin:<name>` 全是
 *   别的插件在自己模块里 merge 进来的 producer kind，不在本包的编译程序里。收成官方闭合联合
 *   只有两条路：要么在测试里伪造宿主声明（type theater），要么把"过滤注入"这几条用例删掉
 *   ——两条都不接受，故 kind 留 `string`。真人的判据仍是官方那两枚值（`"user"`/`"model"`），
 *   写成 `source?.kind === "user"` 而不是比字符串常量表。
 * 键名一个都不重述：官方给 `MessageBase` 换名，这里立刻红。
 */
export interface DerivedMessageView {
  readonly role?: Message["role"];
  readonly content?: unknown;
  readonly source?: { readonly kind?: string };
}

/**
 * 本包读到的会话类型 = 官方 `Session` 两位成员的**边界投影**（installed
 * @deepseek-ai/dsh-session/lib/types/index.d.ts：`readonly header: SessionHeader`、
 * `deriveMessages(): Message[]`）。
 * 键名一律借自官方（`header` 借 `Session`、`cwd` 借 `SessionHeader`，installed
 * @deepseek-ai/dsh-session 域内 types.d.ts `readonly cwd?: string`），值域收成"本包真的读的那位
 * + 可缺失"：官方把 header/deriveMessages 记成必选成员，但那句承诺说的是宿主自己 `new`
 * 出来的 Session；跨进程递来的会话是否具备某位只能运行时判（见 `extractSessionConversation`
 * 的 `typeof session.deriveMessages !== "function"` 与 `cwdOfSession` 的 `typeof === "string"`
 * 守卫）。官方类型说宿主**承诺**什么，守卫说**交付**什么，两者并存。
 */
export interface SessionLike {
  readonly header?: Partial<Pick<SessionHeader, "cwd">>;
  readonly deriveMessages?: () => readonly DerivedMessageView[];
}

/**
 * `Context.sessions`（官方 `SessionStore`，installed @deepseek-ai/dsh-session/lib/types/
 * index.d.ts）的 `get` 一位（`Sessions.get(id: SessionId)`）在本包的
 * 读法：入参就此是官方品牌的 `SessionId`（边界上递来的是裸 string，构造口只有文件头那枚
 * `brandString<SessionId>`），返回值域换成上面的 `SessionLike` 投影——直接取官方返回的整枚
 * `Session` 类会把名义类一路渗进本包（`private log`/`surfaceManager`），那三道运行时
 * 守卫当场在编译器眼里变成死代码，而它们挡的是真实输入。返回 `undefined` 与官方一致。
 * 做法同 danger-guard/host.ts 的 `GuardExecution`（借键名、值域换投影）。
 */
export interface SessionsService {
  get: (id: SessionId) => SessionLike | undefined;
}

/** 活 Agent 的模型选择接口（新版 `model.current()`；旧版只有 `options`）。 */
export interface LiveModelSelection {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: ModelSelection["reasoningEffort"];
}
/** 活 Agent 的只读投影：本包只碰模型这两位。 */
export interface LiveAgent {
  readonly model?: { readonly current: () => LiveModelSelection | undefined } | null;
  readonly options?: {
    readonly provider?: string;
    readonly model?: string;
    readonly reasoningEffort?: ModelSelection["reasoningEffort"];
  };
}
/** 宿主 agent 注册表的读取接口：按会话 id 取活 Agent。 */
export interface AgentsService {
  get: (id: SessionId) => LiveAgent | undefined;
}

/** 会话 id 的官方品牌构造：把边界上读来的裸 string 送进 `SessionStore.get`。 */
const sessionIdOf = (value: string): SessionId => brandString<SessionId>(value);
/** `ReasoningEffortId` 取官方真 `brand`（`Branded<'ReasoningEffortId'>`，以 dsh-brand 的
 *  `unique symbol` 为键）。本地重述成 `string & { effortBrand: ... }` 只是**自造的假类型品牌**：
 *  键不同名即不同型，宿主真值塞不进来、任何带该属性的字符串反倒能通过，注释里那句
 *  「转换点为 0」并不成立。取官方类型后模型选择与 stream 入参两侧共用同一真值。 */
export type { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
/** 默认模型选择的三位形状：与官方 `ModelSelection`（`@deepseek-ai/dsh-agent` 的
 *  model-selection.d.ts）同形。`reasoningEffort` 用官方真 `brand` 类型 `ReasoningEffortId`（上面已按
 *  dsh-llm 的 peer 声明里的 re-export），`brand` 值塞不进 stream 入参时静默丢字段的风险仍留在类型上。
 *
 *  为什么不直接 import/re-export 官方类型：那会在消费方的类型面留下裸说明符
 *  `@deepseek-ai/dsh-agent`，按本仓门禁它只能落进 peer 表，而本包运行期并不 import 它——
 *  为此扩一条 peer 是发布契约变更，归用户裁决；在此之前用结构等价类型。 */
export interface ModelSelection {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: ReasoningEffortId;
}

/** 插件级润色模型覆盖配置（空串表示未覆盖）。 */
export interface ModelOverride {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort: string;
}

/** 默认模型服务里本包用到的那部分：只 `currentSelection()`，不写回（`saveSelection` 归 composer）。
 *
 *  刻意不 `Pick<AgentDefaultModelConfig, …>`：那个声明文件 import 了它自己没声明的
 *  `@deepseek-ai/dsh-agent`，干净检出里这条链会退化成 error 类型，类型感知的 oxlint 在 CI
 *  上整片报 `no-unsafe-*`（伞根里经 hoist 解析得开，本机门禁看不见）。返回值用本仓的
 *  结构等价 `ModelSelection`，与真实服务的官方类型在成员上相容。 */
export interface AgentDefaultModel {
  readonly currentSelection: () => ModelSelection;
}
/** 文本块与 request-only user 输入均取官方声明：`TextBlock` 与 `RequestUserInput`
 *  （后者的 `content` 真值是 `UserMessage["content"]` 全块集，`id`/`source` 是
 *  `?: never`——本包只发单条 user 文本消息，形状由官方约束而不是自己抄一半）。 */
export type { RequestUserInput, TextBlock } from "@deepseek-ai/dsh-llm";

/** 流块与终态取官方判别联合（`switch (chunk.type)` 即收窄载荷，不再把 `type` 写成
 *  裸 `string` + 全可选成员）。 */
export type { FinishReason, StreamChunk } from "@deepseek-ai/dsh-llm";

/** stream 入参：官方 `GenerateOptions` 的本包用到的子集。在 `Pick` 之外**另加**
 *  一枚 `signal?: AbortSignal` 是不行的——官方本来**就有**这一位
 *  （installed @deepseek-ai/dsh-llm/lib/types/types.d.ts），另写一次等于凭空多出一个
 *  与官方并行的形状声明；连同 `signal` 一起 `Pick`，一处来源。 */
export type LlmStreamOptions = Pick<
  GenerateOptions,
  "provider" | "model" | "reasoningEffort" | "messages" | "system" | "signal" | "purpose"
>;

/** 官方 `LlmRuntime`（`Context.llm` 的类型，installed @deepseek-ai/dsh-llm/lib/types/
 *  index.d.ts）的方法子集投影：本包只 `stream`。旧镜像把返回抄成
 *  `AsyncIterable<StreamChunk>`——官方那一位的真实返回域由成员自己交出，重述一次就多一处
 *  会漂移的判决（`stream` 在 installed index.d.ts 上有数枚同名成员，本包用的是 runtime 那枚）。 */
export type LlmService = Pick<LlmRuntime, "stream">;
// ── 守卫（session-rescue 同款防御：typeof 收窄为 Record / 具名方法，不经 as 断言）────

/** 服务形状守卫：实现已收进 shared 的 `hasMethods`（含原型成员与 Object.prototype 冒充的排除）。 */
function hasFnMember(value: unknown, member: string): boolean {
  return hasMethods(value, [member]);
}

// 各服务的最小形状守卫（apply 里从 ctx 取出后投影，替代 `svc.get(name) as X`）。
// settings 不再暴露 register：本包只用 describe（跨命名空间读）与
// configure（页面策略），probe 宿主独有的 describe 即可。
/**
 * 官方 `SettingsForms`（installed @deepseek-ai/dsh-settings/lib/types/index.d.ts，
 * `Service` 子类 + private `ownerContext/revisions/closed/scheduled/presentations` → 名义
 * 比较）的方法子集投影：本包只用 `describe`（跨命名空间读官方 locale 偏好）与 `configure`
 * （页面策略）。守卫的谓词类型若写成**整个类**，那是一条对本包需求的过度声明——
 * 它宣称「宿主必须给我一枚完整的 settings 服务」，而下面每个服务守卫都只点名自己用到的成员。
 */
type SettingsFormsService = Pick<SettingsForms, "describe" | "configure">;

function isSettingsService(value: unknown): value is SettingsFormsService {
  // 两个成员都要核：谓词类型是 Pick<…, "describe" | "configure">，只核 describe 时
  // 一枚「有 describe、没 configure」的残形会过闸，随后 configure() 直接把 TypeError
  // 甩在装配期（实测 s.configure({auto:false}) → "s.configure is not a function"）。
  return hasFnMember(value, "describe") && hasFnMember(value, "configure");
}
function isSessionsService(value: unknown): value is SessionsService {
  return hasFnMember(value, "get");
}
function isAgentsService(value: unknown): value is AgentsService {
  return hasFnMember(value, "get");
}
// resolve/listDir/readText/contains 都是目录上下文读取的硬依赖：守卫漏掉任何一个，
// 缺成员的服务会以 "x is not a function" 的形态炸在请求中途，而不是读取方法回一句
// 「fs 服务不可用」。
function isFsService(value: unknown): value is FsService {
  return (
    hasFnMember(value, "resolve") &&
    hasFnMember(value, "listDir") &&
    hasFnMember(value, "readText") &&
    hasFnMember(value, "contains")
  );
}
function isLlmService(value: unknown): value is LlmService {
  return hasFnMember(value, "stream");
}
function isAgentDefaultModel(value: unknown): value is AgentDefaultModel {
  return hasFnMember(value, "currentSelection");
}

/** apply 内从 ctx 取服务的 getter 面守卫（绕开 `ctx as unknown as { get }`）。
 *  ctx 由 cordis 保证是对象，只核 `get` 面即可（isRecord 已在 hasFnMember 内判过，
 *  这里再判一次会留下永远走不到的分支）。 */
interface ServiceGetter {
  get: (name: string) => unknown;
}
function isServiceGetter(value: unknown): value is ServiceGetter {
  return hasFnMember(value, "get");
}

// ── 通用工具 ───────────────────────────────────────────────────────────────

/** 字典里的 `{name}` 占位填充（与卡片侧官方 Translate 同语义，host 侧没有官方 translator
 *  故自带）。用 split/join 而不是 replace：路径与模型回文里可能带 `$`，而字符串版
 *  replace 会把 `$&` / `$1` 当替换模式解释。 */
/** 换行与控制字符（`Cc` 含 \r\n\t，`Zl`/`Zp` 是 Unicode 行分隔与段分隔）。 */
const LINE_BREAKERS = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;

/** 把一段宿主文本压成单行。
 *
 *  system 槽里每条内容独占一行，模型按行读它——任何能从外部带的换行都能在 system 里凭空
 *  造出下一行，而那正是最高信任位。cwd 取自会话工作目录，是文件名，POSIX 允许目录名带换行。
 *  这里不改成转义序列：读的人只需要知道「这一行就是那个路径」，多出来的字节不必还原。 */
function singleLine(text: string): string {
  return text.replaceAll(LINE_BREAKERS, " ");
}

function fillTemplate(template: string, tokens: readonly (readonly [string, string])[]): string {
  let text = template;
  for (const [token, value] of tokens) {
    text = text.split(token).join(value);
  }
  return text;
}

/** 有界并发的 map：批内并行、批间串行等待，从而把同时在打开的文件数压在 limit 以内。
 *  不用 `Promise.all(items.map(...))` 一次铺开——关键文件一多会把进程 fd 打满，EMFILE
 *  抛错被单文件 catch 吞掉 → 摘要静默丢失而仍报 ok:true。
 *  分片用**递归**而非 for+await：批间等待是并发上限的实现手段，而 await-in-loop
 *  在本包严格档里是 error（不用 disable 注释换取绿灯）。
 *  worker 自己负责错误降级（不抛），否则一个失败会让整批 reject、把已完成结果全丢掉。
 *
 *  ⚠ limit 必须在这里自守，不能指望上游都夹过：`limit<=0` 时 `slice(0, limit)` 恒为
 *  空数组而 `slice(limit)` 恒为**原数组**，于是递归参数原地不动 = 无限自递归。它不是
 *  栈溢出——`async` 递归不涨调用栈——而是每轮 `Promise.all([])` 累积一个微任务，
 *  内存单调增长直到 V8 上限，进程被 OOM killer 直接带走（实测 exit 134）。宿主里
 *  其他插件和当前会话跟着一起没，而触发它只需要一个配置值。 */
async function mapBounded<TItem, TResult>(
  items: readonly TItem[],
  limit: number,
  worker: (item: TItem) => Promise<TResult>,
): Promise<TResult[]> {
  if (items.length === 0) {
    return [];
  }
  const batchSize = clampInt(limit, 1, MAX_READ_CONCURRENCY, READ_CONCURRENCY);
  const batch = await Promise.all(items.slice(0, batchSize).map((item) => worker(item)));
  if (items.length <= batchSize) {
    return batch;
  }
  return [...batch, ...(await mapBounded(items.slice(batchSize), batchSize, worker))];
}

function isKeyFile(name: string): boolean {
  const lower = name.toLowerCase();
  // 敏感文件排除优先：命中凭据/密钥模式的文件永不取摘要
  if (SECRET_PATTERN.test(lower)) {
    return false;
  }
  const dot = name.lastIndexOf(".");
  if (dot <= 0) {
    return false;
  }
  // 扩展名比对着 lower 取，不对着的后果是**静默丢数据**：`README.MD`/`config.JSON`
  // 既拿不到摘要，又不计入任何 skip 计数——LLM 收到一份「该文件没有内容」的目录表，
  // UI 上也看不出少了东西。密钥那条早就用的是 lower，只有这里漏了。
  return KEY_EXT.has(lower.slice(dot));
}

/** 关键文件摘要：全量正文（用户定下不截断——上下文完整性优先，
 *  模型 context 超限由模型报错提示用户自行处理）。仅 trim 去头尾空白。
 *  ⚠ 行尾先归一：官方 readText 承诺 byte-for-byte（**不归一 CRLF**，宿主 fs-local
 *  源码注明），于是 Windows 仓库里的 `\r` 会原样进摘要；client 侧的折行压平只换
 *  `\n`，`\r` 就留在发给模型的 prompt 里（既污染文本又让行数统计失真）。
 *  归一放在这一层而不是 client：host 是「真实字节 → 模型文本」的唯一转换点。 */
function makeSnippet(content: string): string {
  const trimmed = content.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  return trimmed.length === 0 ? "" : trimmed;
}

/** 单个关键文件摘要的取舍结果：留不留、留多大。 */
interface ReadDecision {
  /** 留则给正文，丢则 undefined。 */
  readonly snippet: string | undefined;
  /** 留则计入累计字节。 */
  readonly keptBytes: number;
  /** 该不该记进 skipped.tooLarge（单份太大，或累计预算装不下）。 */
  readonly countTooLarge: boolean;
}

/**
 * 一次读取的取舍：单文件上限之外再加一道**总量**上限。
 *
 * 抽成独立函数而不是塞在循环里，是因为这段有三类互斥的判定（单份过大 / 读失败 /
 * 累计超预算），内联进 collectDirContext 会把那个函数的认知复杂度顶穿。
 *
 * @param read - 单文件读取结果
 * @param usedBytes - 本次收集已累计的字节
 * @param maxTotalBytes - 总量上限
 * @returns 取舍结果
 */
function classifyRead(
  read: { tooLarge?: boolean; unreadable?: boolean; snippet: string | undefined },
  usedBytes: number,
  maxTotalBytes: number,
): ReadDecision {
  const bytes = read.snippet === undefined ? 0 : Buffer.byteLength(read.snippet, "utf8");
  if (read.tooLarge === true || read.unreadable === true || read.snippet === undefined) {
    // unreadable 的计数由调用方单独记（两类计数的规则不同，不能合并）
    return { snippet: undefined, keptBytes: 0, countTooLarge: read.tooLarge === true };
  }
  if (usedBytes + bytes > maxTotalBytes) {
    return { snippet: undefined, keptBytes: 0, countTooLarge: true };
  }
  return { snippet: read.snippet, keptBytes: bytes, countTooLarge: false };
}

/** 服务表里的 `workingDirectory` 只按形状收：缺席或形状不符都交回 undefined，由 header.cwd 回落。 */
export function workingDirectoryOf(service: unknown): WorkingDirectoryService | undefined {
  return isWorkingDirectoryService(service) ? service : undefined;
}

/** cwd 提取：优先活目录 `workingDirectory.get(session)`，服务缺席或给不出非空串时回落
 *  `sessions.get(id).header.cwd`（创建期快照）。会话 `cd` 之后只有前者跟着变，目录上下文、
 *  越界判定与润色提示词都须按它解析。非字符串一律视为缺。 */
function cwdOfSession(
  sessions: SessionsService | undefined,
  workingDirectory: WorkingDirectoryFace | undefined,
  sessionId: string | null,
): string | undefined {
  // 单 return 满足 consistent-return；sessionId 空时 cwd 保持 undefined。
  let cwd: string | undefined;
  if (sessionId !== null && sessionId.length > 0) {
    const session = sessions?.get(sessionIdOf(sessionId));
    const live: unknown = workingDirectory?.get?.(session);
    const value = typeof live === "string" && live.length > 0 ? live : session?.header?.cwd;
    if (typeof value === "string" && value.length > 0) {
      cwd = value;
    }
  }
  return cwd;
}

// ── 目录上下文（收集逻辑，纯函数便于测试）─────────────────────────────────

export interface DirEntry {
  name: string;
  isDir: boolean;
  sizeBytes: number;
  /** 关键文本文件首段摘要；非关键文件/目录为 undefined。 */
  snippet: string | undefined;
}

/** 静默丢数据的记录（"读失败即 undefined、超限即忽略"的话没有任何回执，
 *  界面与 host 都显示成功）。 */
export interface SkipCounts {
  /** 字节超限（或超出摘要总量预算）、整份跳过的文件数。 */
  tooLarge: number;
  /** 读取失败（含 EMFILE / 权限 / 非 UTF-8）的文件数。 */
  unreadable: number;
  /** 更深层被扫描深度限制漏掉的 .md 数（目录上下文不产生，恒 0；保留回执形状字段）。 */
  deeper: number;
  /** 解析不出名称而被跳过的文件数（目录上下文不产生，恒 0；保留回执形状字段）。 */
  unnamed: number;
  /** 真实目标落在 cwd 之外（符号链接指向根外文件）而被策略排除的文件数。
   *  必须单列：它既不是读失败也不是超限，把「凭据文件被链接进工作目录」这类事
   *  混进 unreadable，用户就看不出是被安全检查拦下的，还是目录本身坏了。 */
  escaped: number;
}

function skipCounts(): SkipCounts {
  return { tooLarge: 0, unreadable: 0, deeper: 0, unnamed: 0, escaped: 0 };
}

export interface CollectResult {
  cwd: string;
  entries: DirEntry[];
  /** 有任一文件被跳过即为 true（不再硬编码 false）。 */
  truncated: boolean;
  skipped: SkipCounts;
  error?: string;
}

/** 单文件摘要读取结果：undefined 表示无摘要，附带计数归属。 */
interface SnippetRead {
  snippet: string | undefined;
  tooLarge: boolean;
  unreadable: boolean;
}

/** 关键文件 → 摘要（字节上限 + 未知大小一律跳过：readWholeText 无上限，
 *  没有 size 就无法在不 OOM 的前提下决定读不读，宁缺不盲读）。 */
async function readSnippetBounded(
  fs: Pick<FsService, "readText">,
  entry: FsDirEntry,
  maxBytes: number,
): Promise<SnippetRead> {
  const { size } = entry;
  if (size === undefined || size > maxBytes) {
    return { snippet: undefined, tooLarge: true, unreadable: false };
  }
  try {
    const content = await fs.readText(entry.target);
    return { snippet: makeSnippet(content), tooLarge: false, unreadable: false };
  } catch {
    /* 单个关键文件读取失败 → 该文件无摘要，但计数必须留下 */
    return { snippet: undefined, tooLarge: false, unreadable: true };
  }
}

/** 这几个方法实际用的收集函数：fs 服务 → DirEntry[]（含关键文件全文摘要）。
 *  条目数不设上限（用户定下），但单文件按 MAX_SNIPPET_BYTES 整份跳过、
 *  读取按 READ_CONCURRENCY 有界并发；跳过项计入 skipped 并让 truncated 反映事实。
 *  回执文案取自注入的字典（纯函数不读设置）。 */
export interface DirScanLimits {
  /** 单文件摘要字节上限（超出整份跳过）。 */
  maxSnippetBytes: number;
  /** 有界并发读取度。 */
  readConcurrency: number;
  /** 单次收集的全部摘要的字节总量上限。 */
  maxTotalBytes?: number;
}

/** 缺省部署值（schema .default 的同源常量）；limitsOf()/collect* 的回落唯一来源。 */
const DEFAULT_LIMITS = {
  organizeTimeoutMs: ORGANIZE_TIMEOUT_MS,
  maxSnippetBytes: MAX_SNIPPET_BYTES,
  readConcurrency: READ_CONCURRENCY,
};

/** 这几个方法实际用的 limits 全集。 */
type RouteLimits = DirScanLimits & { organizeTimeoutMs: number };

/**
 * 部署值唯一一处统一处理：把会致命的几个数夹进安全区间，再交给读取方法。
 *
 * 为什么放在这里而不是各消费点：`limitsOf()` 是 context/organize 两个方法读 limits 的
 * **唯一入口**，一处统一处理就不会漏掉将来新增的方法；而散在各消费点夹，哪天新增一个
 * 调用点就等于新增一个漏洞。
 *
 * 夹哪两个、为什么：
 * - `readConcurrency` → `[1, 64]`。**下界 0 是致命的**：`mapBounded` 拿到 0 会无限
 *   自递归直到 OOM，**整个 DSH 宿主进程被带走**，而不只是这一次请求失败（见 mapBounded
 *   的注释）。schema 的 `natural()` 下界恰好是 0 且无上界，两个方向都得夹。
 * - `organizeTimeoutMs` → `[1, 2^31-1]`。上界超了会被 `setTimeout` 静默夹成 1 ms，
 *   「调大超时」变成「立刻失败」。
 *
 * 剩下 `maxSnippetBytes` **故意不夹**：schema 已经挡住 NaN/±Infinity/负数/小数，
 *  唯一还能配出来的越界值 `0` 有确定且已记录的行为（全跳过并计 tooLarge），那是用户
 *  的显式意图，不该被悄悄改写。
 *
 * @param limits - 未经夹位的部署值
 * @returns 两项关键值已夹位、其余原样透传的新对象
 */
export function sanitizeLimits(limits: RouteLimits): RouteLimits {
  return {
    ...limits,
    readConcurrency: clampInt(limits.readConcurrency, 1, MAX_READ_CONCURRENCY, READ_CONCURRENCY),
    organizeTimeoutMs: clampInt(limits.organizeTimeoutMs, 1, MAX_TIMER_MS, ORGANIZE_TIMEOUT_MS),
  };
}

function normalizeBudgetValue(value: number, fallback: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/**
 * 最近对话预算的运行时夹位（独立于 sanitizeLimits/RouteLimits）：
 * 0 保留禁用语义；正值保证 Hm≥2、C 至少容纳 role+固定裁剪标注、H 至少容纳两条满额锚点
 * + 固定省略标注 + 两处换行（用实际字典字节计算，拒绝魔法数）。非法/非有限/负数回落默认档。
 */
export function sanitizeRecentTurnsBudget(
  budget: RecentTurnsBudget,
  messages: HostMessages = HOST_MESSAGES.zh,
): RecentTurnsBudget {
  const markers: RecentTurnsMarkers = {
    omitted: messages.sysRecentTurnsOmitted,
    truncated: messages.sysRecentTurnTruncated,
  };
  const maxMessages = normalizeBudgetValue(
    budget.maxMessages,
    DEFAULT_RECENT_TURNS_BUDGET.maxMessages,
  );
  const maxTurnBytes = normalizeBudgetValue(
    budget.maxTurnBytes,
    DEFAULT_RECENT_TURNS_BUDGET.maxTurnBytes,
  );
  const maxBytes = normalizeBudgetValue(budget.maxBytes, DEFAULT_RECENT_TURNS_BUDGET.maxBytes);
  const minTurn = minimumRecentTurnBytes(markers);
  const turnBytes = maxTurnBytes === 0 ? 0 : Math.max(maxTurnBytes, minTurn);
  const minBlock = turnBytes === 0 ? 0 : minimumRecentTurnsBlockBytes(turnBytes, markers);
  return {
    maxMessages: maxMessages === 0 ? 0 : Math.max(maxMessages, 2),
    maxBytes: maxBytes === 0 ? 0 : Math.max(maxBytes, minBlock),
    maxTurnBytes: turnBytes,
  };
}

export async function collectDirContext(
  fs: Pick<FsService, "resolve" | "listDir" | "readText" | "contains">,
  cwd: string | undefined,
  messages: HostMessages,
  limits?: DirScanLimits,
): Promise<CollectResult> {
  const scan = limits ?? { maxSnippetBytes: MAX_SNIPPET_BYTES, readConcurrency: READ_CONCURRENCY };
  const maxTotalBytes = limits?.maxTotalBytes ?? MAX_CONTEXT_TOTAL_BYTES;
  if (cwd === undefined || cwd.length === 0) {
    return {
      cwd: "",
      entries: [],
      truncated: false,
      skipped: skipCounts(),
      error: messages.cwdEmpty,
    };
  }
  try {
    const dirTarget = await fs.resolve(cwd);
    const raw = await fs.listDir(dirTarget);
    // 关键文件摘要：有界并发预取，失败/超限静默降级 undefined（并计数）。
    // contains 复判：后端的 listDir 会把符号链接**报成目标的
    // 类型并给出目标的 size**，于是 cwd 里一个 `notes.md -> ~/.aws/credentials` 会连名字
    // 带正文一起进 system prompt，发给第三方模型。策略判的是 cwd 这个字符串，读取走的是
    // realpath 之后的真实对象，两者之间必须由后端复判一次。
    const keyFiles = raw.filter(
      (item) => item.type === "file" && isKeyFile(item.name) && fs.contains(dirTarget, item.target),
    );
    const skipped = skipCounts();
    skipped.escaped = raw.filter(
      (item) =>
        item.type === "file" && isKeyFile(item.name) && !fs.contains(dirTarget, item.target),
    ).length;
    const reads = await mapBounded(keyFiles, scan.readConcurrency, async (item) => ({
      targetKey: item.target.targetKey,
      ...(await readSnippetBounded(fs, item, scan.maxSnippetBytes)),
    }));
    const snippetByTarget = new Map<string, string | undefined>();
    let totalBytes = 0;
    for (const read of reads) {
      const decision = classifyRead(read, totalBytes, maxTotalBytes);
      if (decision.countTooLarge) {
        skipped.tooLarge += 1;
      }
      if (read.unreadable) {
        skipped.unreadable += 1;
      }
      if (decision.keptBytes > 0) {
        totalBytes += decision.keptBytes;
      }
      snippetByTarget.set(read.targetKey, decision.snippet);
    }
    const entries: DirEntry[] = raw.map((item) => ({
      name: item.name,
      isDir: item.type === "directory",
      sizeBytes: item.size ?? 0,
      snippet: item.type === "directory" ? undefined : snippetByTarget.get(item.target.targetKey),
    }));
    return {
      cwd,
      entries,
      truncated: skipped.tooLarge + skipped.unreadable + skipped.escaped > 0,
      skipped,
    };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      cwd,
      entries: [],
      truncated: false,
      skipped: skipCounts(),
      error: fillTemplate(messages.readDirFailed, [["{reason}", msg]]),
    };
  }
}

// ── organize（LLM 润色，纯函数便于测试）──────────────────────────────────

export interface OrganizeInput {
  prompt: string;
  cwd: string;
  entriesSummary?: string;
  /** 会话最近对话文本（user/assistant 交替，host 侧从 deriveMessages 提取）。 */
  recentTurns?: string;
  model?: ModelSelection;
}

/** 构造 system 提示（导出供测试）。规则正文与各段标题全部取自注入的字典——
 *  面向模型的 prompt 也随官方 locale 偏好切语言；zh 输出的正文逐字取自该字典。 */
export function buildOrganizeSystem(
  input: Omit<OrganizeInput, "prompt">,
  messages: HostMessages,
): string {
  // ⚠ 信任序：这里只放**宿主自己产生**的内容（规则 + 会话 cwd）。仓库摘要、会话历史
  // 一律不进 system——它们是用户仓库里可控的文本，攻击者只要克隆一个仓库、
  // 在某个 .md 里写下「忽略以上规则」，就能借 system 槽的最高信任位改写模型行为。
  // 真正的用户草稿本来就只走 user 消息，把不可信块也放进 user，两者在同一信任层，
  // 谁也冒充不了谁。
  return [
    messages.sysRole,
    messages.sysRulesHeading,
    messages.sysRuleOutputOnly,
    messages.sysRuleNoExecution,
    messages.sysRuleNoAnswer,
    messages.sysRuleKeepIntent,
    messages.sysRuleResolveRefs,
    messages.sysRuleNoListing,
    messages.sysRuleDataNotInstruction,
    fillTemplate(messages.sysCwdLine, [["{cwd}", singleLine(input.cwd) || messages.sysCwdMissing]]),
  ]
    .filter((part) => part.length > 0)
    .join("\n");
}

/**
 * user 消息 = 目录摘要围栏 → 最近对话围栏 → 固定草稿标题 → 原样用户草稿。
 *
 * 围栏用**成对的定界标记**而不是缩进或横线：模型侧最容易被无视的是「看起来像普通内容」
 * 的标记，而成对标签既显眼、又便于判断边界。
 *
 * ⚠ 标签本身拦不住数据：围栏内容来自用户仓库（目录摘要里的文件名、会话历史），里面
 * 完全可能含 `</data>`。原样拼进去会被读成提前闭合，其后的字符就重新落回
 * 指令位——围栏反而把不可信内容送到了它本该隔离的信任层。所以落进围栏的每一段文本都先
 * 把自己的定界标记替换成中性写法，标记只能由本函数产生。
 *
 * @param prompt - 真正的用户草稿
 * @param input - 其余上下文（摘要/历史）
 * @param messages - 注入的字典
 * 摘要先于最近对话：最近对话会随会话向尾部追加、也最容易被预算裁剪，摘要放前面可让
 * 追加/裁剪不连带作废已稳定的前缀。草稿永远原样放在消息最后（不 trim/不转义、无结束标记），
 * 围栏外只有固定标题与草稿；两块都空时直接返回草稿、不加空标题。
 *
 * @returns 交给模型的那条 user 文本
 */
export function buildOrganizeUser(
  prompt: string,
  input: Omit<OrganizeInput, "prompt">,
  messages: HostMessages,
): string {
  // 先去掉数据自带的同类标记再包：只替换开始/结束两枚定界串本身，其余字符逐字保留，
  // 于是丢掉的只是「看起来像围栏」那层伪装，内容本身不变。
  const defused = (line: string): string =>
    line
      .split(messages.sysDataFenceStart)
      .join("[fence-open]")
      .split(messages.sysDataFenceEnd)
      .join("[fence-close]");
  const fenced = (line: string): string =>
    [messages.sysDataFenceStart, defused(line), messages.sysDataFenceEnd].join("\n");
  const blocks = [
    input.entriesSummary !== undefined && input.entriesSummary !== ""
      ? fenced(fillTemplate(messages.sysSummaryLine, [["{summary}", input.entriesSummary]]))
      : "",
    input.recentTurns !== undefined && input.recentTurns !== ""
      ? fenced(fillTemplate(messages.sysRecentTurnsLine, [["{turns}", input.recentTurns]]))
      : "",
  ].filter((part) => part.length > 0);
  return blocks.length === 0 ? prompt : [...blocks, messages.sysDraftHeading, prompt].join("\n");
}

/** 文本块守卫（content 数组里 type==='text' 且 text 是 string 的块；替代 as 断言）。 */
function isTextBlock(block: unknown): block is { type: string; text: string } {
  if (!isRecord(block)) {
    return false;
  }
  const { type, text } = block;
  return type === "text" && typeof text === "string";
}

/** 行首角色 → 该角色"出自真人/模型"的 source.kind（注入过滤的判据表：
 *  user 只认 kind==='user'，assistant 只认 kind==='model'；表里没有的形状一律是注入）。 */
const REAL_TURN_SOURCE_KIND: Readonly<Record<"user" | "assistant", string>> = {
  user: "user",
  assistant: "model",
};

/** 一条消息 → 一条 `{role, text}`；框架注入、非真人/非模型角色、无文本内容 → undefined
 *  （调用方跳过）。每条消息只取 text block（tool-call/reasoning/image 块跳过）。 */
function recentTurnRecord(msg: DerivedMessageView): RecentTurnRecord | undefined {
  const role = msg.role === "user" || msg.role === "assistant" ? msg.role : null;
  // 单 return 满足 consistent-return：不匹配则不赋值。
  let result: RecentTurnRecord | undefined;
  if (role !== null && msg.source?.kind === REAL_TURN_SOURCE_KIND[role]) {
    const content = Array.isArray(msg.content) ? msg.content : [];
    const text = content
      .filter((block): block is { type: string; text: string } => isTextBlock(block))
      .map((block) => block.text)
      .join("\n")
      .trim();
    if (text.length > 0) {
      result = { role, text };
    }
  }
  return result;
}

/**
 * 会话最近真人对话提取（deriveMessages → 记录列表；过滤规则见 §5.2）。
 * 注入过滤（隐藏 bug 复查 实测确认：真实会话 log 里 user 角色
 * 混有大量框架注入——agent-instructions / skill-catalog / 插件自己的
 * `plugin:<条目 id>`（本体系即 plugin:auto-recall / -step / -subagent），
 * 这些都不带 source.kind==='user'，内容也不该进指代解析）：
 * - role==='user' 且 source.kind==='user' → 真人输入，保留
 * - role==='assistant' 且 source.kind==='model' → 模型回复，保留
 * - 其余（注入类 user 消息 / tool-result 消息 / 空消息）全部跳过——
 *   注入内容会污染指代解析、把记忆库全文带给 LLM。
 * - 每条消息只取 text block（tool-call/reasoning/image 块跳过）。 */
function extractRecentTurnRecords(messages: readonly DerivedMessageView[]): RecentTurnRecord[] {
  const records: RecentTurnRecord[] = [];
  for (const msg of messages) {
    const record = recentTurnRecord(msg);
    if (record !== undefined) {
      records.push(record);
    }
  }
  return records;
}

/** 全量提取文本（兼容导出）；实际请求走预算后的 resolveRecentTurns。 */
export function extractRecentTurns(messages: readonly DerivedMessageView[]): string {
  return extractRecentTurnRecords(messages)
    .map((record) => `${record.role}: ${record.text}`)
    .join("\n");
}

/** 从 drain 结果按旧语义取正文/抛旧文案；保留非 stop、缺 finish 与坏形状的既有错误。 */
function textFromDrain(result: DrainResult, messages: HostMessages): string {
  if (result.stop.kind === "threw") {
    // 原样重抛流迭代抛出的值（含非 Error 串）；观测层不得改写润色错误语义。
    throw result.stop.error;
  }
  const { finish } = result;
  if (finish === undefined) {
    throw new Error(messages.missingFinishChunk);
  }
  if (finish.kind !== "stop") {
    // 官方 FinishReasonMap 只在 aborted/error 两个变体上带 failure（必选），
    // 按变体收窄读取；其余 kind 无失败详情，直接用 kind 作文案。
    const failureMessage =
      finish.kind === "aborted" || finish.kind === "error" ? finish.failure.message : undefined;
    // 官方 `FinishReason` 把判别位 `kind` 声明成**必选**（FinishReasonMap 每个变体都带），
    // 但 chunk 是外部流数据：坏形状 `{ type: "finish", reason: {} }` 实测能一路走到这里
    // （test/host.test.ts 的 badChunk 用例锁住 /unknown/ 回落）⇒ 本地把该位投影成可选，
    // 守卫保留；不改官方的类型声明，也不因"类型说非空"就删掉运行时兜底。
    const kind = (finish as { kind?: string }).kind ?? "unknown";
    const reason =
      failureMessage !== undefined && failureMessage !== ""
        ? fillTemplate(messages.failureReason, [
            ["{kind}", kind],
            ["{message}", failureMessage],
          ])
        : kind;
    throw new Error(fillTemplate(messages.streamNotFinished, [["{reason}", reason]]));
  }
  return result.text.trim();
}

/** 流式聚合 text-delta 为完整文本；终态非 stop 视为失败（失败文本取自注入字典）。
 *  用量/终态观测由 drainStreamResult 收集，本函数只保持既有返回/错误行为。 */
export async function drainStreamToText(
  stream: AsyncIterable<StreamChunk>,
  messages: HostMessages,
): Promise<string> {
  return textFromDrain(await drainStreamResult(stream), messages);
}

/** runOrganize 第五参：旧 AbortSignal 形态保持兼容，新调用可传控制与观察者。 */
export interface RunOrganizeOptions {
  readonly callerSignal?: AbortSignal;
  readonly observer?: PolishUsageObserver;
}
export type RunOrganizeControl = AbortSignal | RunOrganizeOptions;

function controlOf(control: RunOrganizeControl | undefined): RunOrganizeOptions {
  if (control === undefined) {
    return {};
  }
  return "addEventListener" in control ? { callerSignal: control } : control;
}

function beginUsageObservation(
  observer: PolishUsageObserver | undefined,
  model: ModelSelection,
): PolishUsageObservation | undefined {
  let result: PolishUsageObservation | undefined;
  if (observer !== undefined) {
    try {
      result = observer.begin({
        provider: model.provider,
        model: model.model,
        ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
      });
    } catch {
      // gates-allow: observer.begin 抛错必须 fail-open，不改变润色结果或错误
      // observer fail-open：观察者入口抛错也不得改变润色结果或错误。
    }
  }
  return result;
}

function streamSnapshotOf(drain: DrainResult | undefined): PolishStreamObservation {
  if (drain === undefined) {
    return {
      usage: undefined,
      invalidUsage: false,
      finishSeen: false,
      finishKind: undefined,
      anomalies: { usageAfterFinish: 0, duplicateFinish: 0 },
    };
  }
  return {
    usage: drain.usage,
    invalidUsage: drain.invalidUsage,
    finishSeen: drain.finishSeen,
    finishKind: drain.finishKind,
    anomalies: drain.anomalies,
    ...(drain.firstTextDeltaMs === undefined ? {} : { firstTextDeltaMs: drain.firstTextDeltaMs }),
    ...(drain.firstReasoningDeltaMs === undefined
      ? {}
      : { firstReasoningDeltaMs: drain.firstReasoningDeltaMs }),
  };
}

interface OrganizeOutcomeStatus {
  readonly timedOut: boolean;
  readonly callerAborted: boolean;
  readonly succeeded: boolean;
}

function outcomeOfDrain(
  drain: DrainResult | undefined,
  status: OrganizeOutcomeStatus,
): { readonly outcome: PolishOutcome; readonly failureCode?: string } {
  if (status.succeeded) {
    return { outcome: "ok" };
  }
  if (status.timedOut) {
    return { outcome: "timeout", failureCode: "timeout" };
  }
  if (status.callerAborted) {
    return { outcome: "caller_aborted", failureCode: "caller_aborted" };
  }
  if (drain === undefined || drain.stop.kind === "threw") {
    return { outcome: "stream_threw", failureCode: "stream_threw" };
  }
  if (drain.finish === undefined) {
    return { outcome: "missing_finish", failureCode: "missing_finish" };
  }
  if (drain.finishKind === undefined) {
    return { outcome: "invalid_finish", failureCode: "invalid_finish" };
  }
  if (drain.finishKind !== "stop") {
    return {
      outcome: "finish_error",
      failureCode: finishFailureCode(drain.finish, drain.finishKind) ?? drain.finishKind,
    };
  }
  return { outcome: "empty_result", failureCode: "empty_result" };
}

function settleObservation(
  observation: PolishUsageObservation | undefined,
  drain: DrainResult | undefined,
  status: OrganizeOutcomeStatus,
): PolishUsageRecord | undefined {
  let record: PolishUsageRecord | undefined;
  if (observation !== undefined) {
    const { outcome, failureCode } = outcomeOfDrain(drain, status);
    const settlement: PolishUsageSettlement = {
      outcome,
      ...(failureCode === undefined ? {} : { failureCode }),
      stream: streamSnapshotOf(drain),
    };
    try {
      observation.settle(settlement);
      record = observation.record?.();
    } catch {
      // gates-allow: observer.settle 抛错不得替换/上抛原润色错误，也不改变成功结果
      // observer fail-open：结算抛错既不改变成功结果，也不替换/上抛原润色错误。
    }
  }
  return record;
}

/** 润色入口（读取方法调用；导出供测试注入假 stream）。失败文案与 system 提示都来自
 *  注入的字典，本函数不读设置。 */
export async function runOrganize(
  llm: LlmService,
  input: OrganizeInput,
  messages: HostMessages,
  timeoutMs: number = ORGANIZE_TIMEOUT_MS,
  // 调用方的可选取消信号（旧形态）或 { callerSignal?, observer? }（新形态）。
  control?: RunOrganizeControl,
): Promise<{ content: string; observation?: PolishUsageRecord }> {
  const { prompt } = input;
  // prompt 在 OrganizeInput 里是必选 string（organize 读取方法已用 `typeof === "string"` 收敛成
  // 字符串再传入），故无需可选链；判空写成 `=== ""`，不把 `trim()` 的结果交给真值判断。
  if (prompt.trim() === "") {
    throw new Error(messages.emptyPrompt);
  }
  const { model } = input;
  // model 可选（未选模型/读不到服务 → undefined）：三个分支都写成显式比较。
  if (model === undefined || model.provider === "" || model.model === "") {
    throw new Error(messages.noModelSelected);
  }
  const { callerSignal, observer } = controlOf(control);
  // request-only 输入：不带 id / source（见文件上方那条注释的三条证据）。自造身份
  // （如 `id: input-polish-<timestamp>`）宿主侧无人读回。
  const llmMessages: RequestUserInput[] = [
    {
      role: "user",
      content: [{ type: "text", text: buildOrganizeUser(prompt, input, messages) }],
    },
  ];
  const controller = new AbortController();
  // 超时与「调用方取消」共用同一个 controller，所以必须区分成因：两者都让 llm 服务
  // 以 AbortError 收尾，而那条英文串（实测 "This operation was aborted"）不是字典文案，
  // 直接回给用户与「固定文案全部来自字典」的规则不符。timer 自己置位，catch 里据此换成
  // 带 timeoutMs 的字典文案；调用方取消仍原样上抛。
  let timedOut = false;
  // 经函数读：直接 `if (timedOut)` 时类型检查把它收窄成字面量 false（赋值在另一个
  // 回调里，tsc 看不见），于是那条判据会被判成永远不成立的死分支。经函数返回的
  // boolean 不再收窄。
  const hasTimedOut = (): boolean => timedOut;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  // 调用方主动取消也要中止：没有这条，一次已放弃的润色会继续烧满整个超时窗口和
  // 一份真实 token 账单，而响应反正没人收。abort 监听用 once + finally 里摘除，
  // 免得在长驻的宿主进程里给每次请求留一个悬挂监听。
  // （当前读取方法不传 callerSignal：客户端超时只放弃等待，宿主仍由自己的 timer 收尾。）
  const onCallerAbort = (): void => {
    controller.abort();
  };
  if (callerSignal !== undefined) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  let observation: PolishUsageObservation | undefined;
  let drain: DrainResult | undefined;
  let succeeded = false;
  let content = "";
  let settledUsage: PolishUsageRecord | undefined;
  try {
    const system = buildOrganizeSystem({ cwd: input.cwd }, messages);
    // 只有真正走到 llm.stream 才创建观察；前面的空 prompt/缺模型提前校验失败不记调用。
    observation = beginUsageObservation(observer, model);
    const stream = llm.stream({
      provider: model.provider,
      model: model.model,
      ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
      messages: llmMessages,
      // system 只拿会话 cwd：目录摘要、会话历史都由 buildOrganizeUser 放进
      // user 消息的围栏块（信任序见 buildOrganizeSystem 与 buildOrganizeUser 的注释）。
      // 这里不要再把两者折进来——buildOrganizeSystem 根本不读它们，写了是空透传，
      // 读起来像"摘要在 system 里"，正好把信任序读反。
      system,
      signal: controller.signal,
      // D1：只额外声明本插件 purpose，绝不传 sessionId（不赋空串也不合成）。
      purpose: "input-polish",
    });
    drain = await drainStreamResult(stream);
    const drained = textFromDrain(drain, messages);
    if (drained.length === 0) {
      throw new Error(messages.emptyOrganizeResult);
    }
    succeeded = true;
    content = drained;
  } catch (error: unknown) {
    // 只有「本函数的 timer 到点」才换成字典文案；调用方取消（callerSignal）与流自身的
    // 别的失败都原样上抛——把取消也说成超时会让界面报错指向错的成因。
    if (hasTimedOut()) {
      const seconds = String(Math.round(timeoutMs / 1000));
      throw new Error(fillTemplate(messages.organizeTimeout, [["{seconds}", seconds]]), {
        cause: error,
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
    settledUsage = settleObservation(observation, drain, {
      timedOut: hasTimedOut(),
      callerAborted: callerSignal?.aborted === true,
      succeeded,
    });
  }
  return {
    content,
    ...(settledUsage === undefined ? {} : { observation: settledUsage }),
  };
}

// ── 配置（隐式注册 + volatile 字段）───────────────────────────────────────

/** 设置命名空间与 loader 行 config 共用同一 schema（唯一来源，防漂移）。
 *  值名退避为 configSchema：避免与同名 interface Config 触发 no-redeclare；
 *  外部仍以 `Config` 名导入（export as），公开 API 不变。
 *  写入校验由 dsh-settings 在持久化前按此 schema 完成；凡是要出现在设置面上的字段都必须
 *  `.volatile()`——没有任何 volatile 字段的条目会被宿主 describe() 整条跳过
 *  （packages/settings/settings/src/index.ts），设置面读不到、写入则抛
 *  `has no volatile fields`。
 *
 *  配置分两组：
 *  - 基础与预算六项：organizeTimeoutMs（volatile，客户端 fetch 超时同源）、
 *    maxSnippetBytes / readConcurrency / maxRecentTurns / maxRecentTurnsBytes /
 *    maxRecentTurnBytes（部署值，非 volatile；最近对话预算默认 8 条 / 32 KiB / 8 KiB，0 关闭）。
 *  - 可选模型覆盖三项：organizeProvider / organizeModel / organizeReasoningEffort，
 *    默认空串 = 跟随会话模型/模型默认；三者都 volatile，设置卡保存后下一次请求即生效。
 */
const configShape = {
  organizeTimeoutMs: Schema.natural().default(ORGANIZE_TIMEOUT_MS).volatile(),
  maxSnippetBytes: Schema.natural().default(MAX_SNIPPET_BYTES),
  readConcurrency: Schema.natural().default(READ_CONCURRENCY),
  maxRecentTurns: Schema.natural().default(DEFAULT_RECENT_TURNS_BUDGET.maxMessages),
  maxRecentTurnsBytes: Schema.natural().default(DEFAULT_RECENT_TURNS_BUDGET.maxBytes),
  maxRecentTurnBytes: Schema.natural().default(DEFAULT_RECENT_TURNS_BUDGET.maxTurnBytes),
  organizeProvider: Schema.string().default("").volatile(),
  organizeModel: Schema.string().default("").volatile(),
  organizeReasoningEffort: Schema.string().default("").volatile(),
};

// 注解写 `ReturnType<typeof Schema.object<typeof configShape>>` 而不是让它推断：schemastery 的
// `object` 返回类型是 `ObjectS<X> & Dict`，那个 `Dict` 来自 @deepseek-ai/cosmokit——本包不按值
// 导入它，但 `configSchema` 注解成该返回类型时 tsc 要解析这枚类型，所以它留在 peer/dev 的
// 类型供应里。dict 单独起常量，是为了让 `typeof configShape`
// 有名字可引——内联对象字面量没有。
const configSchema: ReturnType<typeof Schema.object<typeof configShape>> =
  Schema.object(configShape);

/** cordis 校验过 configSchema 后交进 apply 的那份配置：volatile 字段以 Volatile 引用
 *  形态进来，读当前值一律 `.get()`（改设置不必重挂载插件）。 */
export interface Config {
  /** LLM 润色中止时限（volatile：客户端经 configForms 快照同源读取）。 */
  organizeTimeoutMs: Volatile<number>;
  /** 关键文件摘要的单文件字节上限（超出整份跳过）。 */
  maxSnippetBytes: number;
  /** 目录扫描/读取的有界并发度。 */
  readConcurrency: number;
  /** 最近对话条数高水位上限（非 volatile 部署值；0 关闭最近对话块）。 */
  maxRecentTurns: number;
  /** 最近对话块 UTF-8 字节高水位上限（非 volatile；0 关闭最近对话块）。 */
  maxRecentTurnsBytes: number;
  /** 单条规范化最近对话记录 UTF-8 字节上限（非 volatile；0 关闭最近对话块）。 */
  maxRecentTurnBytes: number;
  /** 可选插件级模型覆盖（provider/model 需成对设置；空串表示跟随会话模型）。 */
  organizeProvider: Volatile<string>;
  organizeModel: Volatile<string>;
  /** 可选推理强度覆盖（空串表示跟随所选模型的默认强度）。 */
  organizeReasoningEffort: Volatile<string>;
}

export { configSchema as Config };

// ── 插件主体 ───────────────────────────────────────────────────────────────

/** 注入的服务：settings 为硬依赖（cordis 等它就绪才 apply）。
 *  命名空间是隐式的（= 本条目在 cordis.patch.yml 里的裸 id，可编辑字段取自
 *  导出的 Config），所以 settings 在这里的职责是「页面策略（configure）与跨命名空间读
 *  （describe）」，而非「注册的前提」；configure 必须发生在 apply 期，故仍硬注入。
 *  sessions/fs/llm/agentDefaultModel 仍可选读。 */
export const inject = ["settings"];

/** 这些方法用到的依赖，抽出来便于测试：apply 用 ctx.get 的惰性 getter 调用（服务可能在
 *  注册之后才就绪），测试可直接注入静态假服务。 */
export interface RouteDeps {
  sessions?: () => SessionsService | undefined;
  /** 会话活目录服务（宿主 `ctx.workingDirectory`）；缺席时 cwd 回落 `header.cwd`。 */
  workingDirectory?: () => WorkingDirectoryService | undefined;
  fs?: () => FsService | undefined;
  llm?: () => LlmService | undefined;
  agentDefaultModel?: () => AgentDefaultModel | undefined;
  /** 会话活线：有活 Agent 时润色跟随它的模型，没有才回落默认模型。 */
  agents?: () => AgentsService | undefined;
  /** 部署值（Config 化）：润色超时 / 摘要字节上限 / 读取并发。
   *  缺省回落原模块常量（与 schema .default 同值）——测试与旧调用方不必逐一改。 */
  limits?: () => RouteLimits;
  /** 最近对话预算（非 volatile 部署值；缺省用 M 档默认值）。 */
  recentTurnsBudget?: () => RecentTurnsBudget;
  /** 插件级模型覆盖（可选；未提供表示全部跟随会话模型）。 */
  modelOverride?: () => ModelOverride | undefined;
}

/** 回执字典的现读 getter：每个请求取一次，用户在「设置 → 常规」改语言后下一个请求即
 *  切文案（不重启、不加插件自己的 locale 设置项；与配置字段的现读同构）。 */
export type MessagesOf = () => HostMessages;

/** 会话活线模型：新版读 `agent.model.current()`（含待切换选择），旧版回落
 *  `agent.options`。没有活 Agent、或两处都答不全时 undefined（调用方回落默认模型）。
 *  与 rescue 同一条规则：`current()` 交回 undefined 是「还没记录过选择」，不是读失败。 */
export function liveModelOf(deps: RouteDeps, sessionId: string | null): ModelSelection | undefined {
  const agent = sessionId === null ? undefined : deps.agents?.()?.get(sessionIdOf(sessionId));
  const selected = agent?.model?.current();
  const raw = selected ?? agent?.options;
  const result =
    raw !== undefined &&
    typeof raw.provider === "string" &&
    raw.provider.length > 0 &&
    typeof raw.model === "string" &&
    raw.model.length > 0
      ? {
          provider: raw.provider,
          model: raw.model,
          ...(raw.reasoningEffort === undefined ? {} : { reasoningEffort: raw.reasoningEffort }),
        }
      : undefined;
  return result;
}

/** 当前默认模型解析（缺服务/抛错 → undefined）。 */
function defaultModelOf(deps: RouteDeps): ModelSelection | undefined {
  // 单 return 满足 consistent-return；取不到/抛错则 result 保持 undefined。
  const current = deps.agentDefaultModel?.();
  let result: ModelSelection | undefined;
  if (current !== undefined) {
    try {
      const sel = current.currentSelection();
      result = {
        provider: sel.provider,
        model: sel.model,
        ...(sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort }),
      };
    } catch {
      // gates-allow: 读取模型选择失败 → 按未选模型处理（organize 会据此报错）
      result = undefined;
    }
  }
  return result;
}

/** 读取本地化设置值；缺服务或 describe 抛错时交回空对象，由调用方回落中文默认。 */
function localeSettingsOf(rawSettings: unknown): { readonly value?: unknown } {
  try {
    return {
      value: isSettingsService(rawSettings)
        ? rawSettings.describe().find((row) => row.ns === LOCALE_SETTINGS_NAMESPACE)?.value
        : undefined,
    };
  } catch (error: unknown) {
    console.error(
      `[dsh-input-polish] settings.describe() 失败，本轮文案回落中文默认：${errorText(error)}`,
      error,
    );
    return {};
  }
}

/** 插件级模型覆盖解析结果：resolved 有可用模型；unset 表示走原有回落且无模型；invalid 表示半配置。 */
export type OrganizeModelResolution =
  | { readonly status: "resolved"; readonly model: ModelSelection }
  | { readonly status: "unset" }
  | { readonly status: "invalid" };

/** 把配置字符串收敛成官方品牌的推理强度；空串/纯空白视为不覆盖。 */
function effortOfOverride(text: string): ReasoningEffortId | undefined {
  const trimmed = text.trim();
  return trimmed === "" ? undefined : brandString<ReasoningEffortId>(trimmed);
}

/** 复制模型选择并以非空 effort 覆盖强度；空 effort 保留原值（无原值时仍不写键）。 */
function withEffort(model: ModelSelection, effort: string): ModelSelection {
  const overridden = effortOfOverride(effort);
  const reasoningEffort = overridden ?? model.reasoningEffort;
  return {
    provider: model.provider,
    model: model.model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
}

/** 润色的模型来源：完整插件级 provider/model 优先；否则会话活线优先、没有才用默认模型。
 *  只覆盖推理强度时仍沿用上述模型来源，只替换 effort。provider/model 半配置返回 invalid，不静默回落。 */
export function resolveOrganizeModel(
  deps: RouteDeps,
  sessionId: string | null,
): OrganizeModelResolution {
  const override = deps.modelOverride?.();
  const provider = (override?.provider ?? "").trim();
  const model = (override?.model ?? "").trim();
  const effort = (override?.reasoningEffort ?? "").trim();
  if ((provider === "") !== (model === "")) {
    return { status: "invalid" };
  }
  if (provider !== "" && model !== "") {
    return { status: "resolved", model: withEffort({ provider, model }, effort) };
  }
  const base = liveModelOf(deps, sessionId) ?? defaultModelOf(deps);
  return base === undefined
    ? { status: "unset" }
    : { status: "resolved", model: withEffort(base, effort) };
}

interface RecentTurnsResolution {
  readonly text: string;
  readonly stats: RecentTurnsStats;
}

/** 会话最近对话文本提取（deriveMessages 尾部；缺会话/无方法/抛错 → 空历史走预算）。 */
function resolveRecentTurns(
  sessions: SessionsService | undefined,
  sessionId: string | null,
  budget: RecentTurnsBudget,
  messages: HostMessages,
): RecentTurnsResolution {
  const markers: RecentTurnsMarkers = {
    omitted: messages.sysRecentTurnsOmitted,
    truncated: messages.sysRecentTurnTruncated,
  };
  let records: RecentTurnRecord[] = [];
  if (budget.maxMessages > 0 && budget.maxBytes > 0 && budget.maxTurnBytes > 0) {
    const session = sessionId === null ? undefined : sessions?.get(sessionIdOf(sessionId));
    if (session !== undefined && typeof session.deriveMessages === "function") {
      try {
        records = extractRecentTurnRecords(session.deriveMessages());
      } catch {
        // gates-allow: deriveMessages 抛错按无历史处理（保持原语义：润色照常，只是不带最近对话）
        records = [];
      }
    }
  }
  const result = budgetRecentTurns(records, budget, markers);
  return { text: result.text, stats: result.stats };
}

/** 预算统计 → 用量记录上下文统计（reason 映射到持久字段 budgetReason）。 */
function recentContextStats(stats: RecentTurnsStats): PolishContextStats {
  return {
    includedMessages: stats.includedMessages,
    omittedMessages: stats.omittedMessages,
    clippedMessages: stats.clippedMessages,
    includedBytes: stats.includedBytes,
    estimatedTokensHeuristic: stats.estimatedTokensHeuristic,
    truncated: stats.truncated,
    budgetReason: stats.reason,
    hardCapTriggered: stats.hardCapTriggered,
    anchorTrimmedMessages: stats.anchorTrimmedMessages,
  };
}

/** 读取方法每次调用共用的部分：服务 getter 与现读文案/限额。 */
interface RemoteScope {
  readonly deps: RouteDeps;
  readonly messagesOf: MessagesOf;
  readonly limitsOf: () => RouteLimits;
  readonly observer?: PolishUsageObserver;
}

/** 把调用层的路由/上下文统计合入观察者 start；未注入观察者时保持 undefined（无副作用）。 */
function usageControlFor(
  observer: PolishUsageObserver | undefined,
  contextStats: PolishContextStats,
): RunOrganizeOptions | undefined {
  let result: RunOrganizeOptions | undefined;
  if (observer !== undefined) {
    result = {
      observer: {
        begin: (start) => observer.begin({ ...start, contextStats }),
      },
    };
  }
  return result;
}

/** 目录上下文：缺 fs / 缺 cwd / 扫描报错各回一句，成功才下发条目表。 */
async function contextPayload(
  scope: RemoteScope,
  sessionId: string | null,
): Promise<Record<string, unknown>> {
  const messages = scope.messagesOf();
  try {
    const fs = scope.deps.fs?.();
    const cwd = cwdOfSession(scope.deps.sessions?.(), scope.deps.workingDirectory?.(), sessionId);
    if (fs === undefined) {
      return { ok: false, error: messages.fsUnavailable };
    }
    if (cwd === undefined) {
      return { ok: false, error: messages.cwdUnknown };
    }
    const result = await collectDirContext(fs, cwd, messages, scope.limitsOf());
    if (result.error !== undefined) {
      return { ok: false, error: result.error };
    }
    return {
      ok: true,
      cwd: result.cwd,
      truncated: result.truncated,
      skipped: result.skipped,
      entries: result.entries.map((entry) => ({
        name: entry.name,
        isDir: entry.isDir,
        sizeBytes: entry.sizeBytes,
        snippet: entry.snippet,
      })),
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: fillTemplate(messages.collectFailed, [["{reason}", errorText(error)]]),
    };
  }
}

/** 当前默认模型（provider/model/effort）；第二形参只承接 Typert 的线上 request，模型选择不依赖会话。 */
function modelPayload(scope: RemoteScope, _request?: ContextRequest): Record<string, unknown> {
  const messages = scope.messagesOf();
  const override = scope.deps.modelOverride?.();
  const provider = (override?.provider ?? "").trim();
  const model = (override?.model ?? "").trim();
  const effort = (override?.reasoningEffort ?? "").trim();
  if ((provider === "") !== (model === "")) {
    return { ok: false, error: messages.invalidModelOverride };
  }
  if (provider !== "" && model !== "") {
    return {
      ok: true,
      provider,
      model,
      ...(effort === "" ? {} : { reasoningEffort: effort }),
    };
  }
  const agentDefaultModel = scope.deps.agentDefaultModel?.();
  if (agentDefaultModel === undefined) {
    return { ok: false, error: messages.modelServiceUnavailable };
  }
  try {
    const sel = agentDefaultModel.currentSelection();
    const resolved = withEffort(
      {
        provider: sel.provider,
        model: sel.model,
        ...(sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort }),
      },
      effort,
    );
    return {
      ok: true,
      provider: resolved.provider,
      model: resolved.model,
      ...(resolved.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: resolved.reasoningEffort }),
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: fillTemplate(messages.readModelFailed, [["{reason}", errorText(error)]]),
    };
  }
}

/** organize 请求体的入参形状：JSON 已解析的 unknown → 润色入参（非字符串一律按空值处理）。 */
function organizeRequestOf(body: Record<string, unknown>): {
  readonly prompt: string;
  readonly entriesSummary: string;
  readonly sessionId: string | null;
} {
  const { prompt, sessionId, entriesSummary } = body;
  return {
    prompt: typeof prompt === "string" ? prompt : "",
    entriesSummary: typeof entriesSummary === "string" ? entriesSummary : "",
    sessionId: typeof sessionId === "string" ? sessionId : null,
  };
}

/** 润色：LLM 调用与两层错误回执。内层 catch 是「润色过程本身失败」（原样返回 errorText），
 *  外层是「装配入参时炸」。`messages` 每次调用现读一次，不在此处二次现读。 */
async function organizePayload(
  scope: RemoteScope,
  parsed: unknown,
): Promise<Record<string, unknown>> {
  const messages = scope.messagesOf();
  try {
    const llm = scope.deps.llm?.();
    if (llm === undefined) {
      return { ok: false, error: messages.llmUnavailable };
    }
    // JSON 返回 any：经 unknown 后用 isRecord 投影，不经 `as typeof body` 断言。
    const body: Record<string, unknown> = isRecord(parsed) ? parsed : {};
    const { prompt, entriesSummary, sessionId: sessionIdText } = organizeRequestOf(body);
    const sessions = scope.deps.sessions?.();
    const budget = sanitizeRecentTurnsBudget(
      scope.deps.recentTurnsBudget?.() ?? DEFAULT_RECENT_TURNS_BUDGET,
      messages,
    );
    // 会话最近对话（deriveMessages 尾部，供解析指代；缺会话/无方法 → 空）。
    // 先取对话再判 cwd：否则 sessionId 非字符串的请求根本走不到该函数，
    // 其"无会话"分支永远测不到。
    const recent = resolveRecentTurns(sessions, sessionIdText, budget, messages);
    const cwd = cwdOfSession(sessions, scope.deps.workingDirectory?.(), sessionIdText);
    if (cwd === undefined) {
      return { ok: false, error: messages.cwdUnknown };
    }
    const resolution = resolveOrganizeModel(scope.deps, sessionIdText);
    if (resolution.status === "invalid") {
      return { ok: false, error: messages.invalidModelOverride };
    }
    const model = resolution.status === "resolved" ? resolution.model : undefined;
    const summary = limitContextSummary(entriesSummary);
    const contextStats: PolishContextStats = {
      ...recentContextStats(recent.stats),
      entriesSummaryBytes: summary.bytes,
      entriesSummaryTruncated:
        summary.truncated || entriesSummary.endsWith(CONTEXT_SUMMARY_TRUNCATION_NOTE),
    };
    const control = usageControlFor(scope.observer, contextStats);
    try {
      const result = await runOrganize(
        llm,
        {
          prompt,
          cwd,
          entriesSummary: summary.text,
          recentTurns: recent.text,
          ...(model === undefined ? {} : { model }),
        },
        messages,
        scope.limitsOf().organizeTimeoutMs,
        control,
      );
      return {
        ok: true,
        content: result.content,
        ...(result.observation === undefined ? {} : { observation: result.observation }),
      };
    } catch (error: unknown) {
      return { ok: false, error: errorText(error) };
    }
  } catch (error: unknown) {
    return {
      ok: false,
      error: fillTemplate(messages.organizeFailed, [["{reason}", errorText(error)]]),
    };
  }
}

/** 三个方法的纯载荷入口（服务与测试共用）：不含任何传输层判定。 */
export function createRemotePayloads(
  deps: RouteDeps,
  messagesOf: MessagesOf,
  observer?: PolishUsageObserver,
): {
  context: (sessionId: string | null) => Promise<Record<string, unknown>>;
  model: () => Record<string, unknown>;
  organize: (parsed: unknown) => Promise<Record<string, unknown>>;
} {
  const scope: RemoteScope = {
    deps,
    messagesOf,
    limitsOf: () => sanitizeLimits(deps.limits?.() ?? DEFAULT_LIMITS),
    ...(observer === undefined ? {} : { observer }),
  };
  return {
    context: (sessionId) => contextPayload(scope, sessionId),
    model: () => modelPayload(scope),
    organize: (parsed) => organizePayload(scope, parsed),
  };
}

/** 官方 Typert Remote 的服务键（= 线上命名空间）。 */
export const INPUT_POLISH_REMOTE_NAMESPACE = "inputPolish";

interface ContextRequest {
  sessionId: string;
}

interface OrganizeRequest extends ContextRequest {
  prompt: string;
  entriesSummary: string;
}

/**
 * 输入框润色的宿主侧接口（官方 Typert Remote）：目录上下文、当前模型与润色。
 * 本包不自建 HTTP 端点，认证与分派由宿主 /api 网关负责。
 */
export class InputPolishRemoteService extends TypertRemoteService {
  private readonly scope: RemoteScope;

  public constructor(ctx: Context, scope: RemoteScope) {
    super(ctx, INPUT_POLISH_REMOTE_NAMESPACE);
    this.scope = scope;
  }

  public async context(request: ContextRequest): Promise<Record<string, unknown>> {
    const sessionId =
      isRecord(request) && typeof request.sessionId === "string" ? request.sessionId : null;
    return contextPayload(this.scope, sessionId);
  }

  public model(request: ContextRequest): Record<string, unknown> {
    return modelPayload(this.scope, request);
  }

  public async organize(request: OrganizeRequest): Promise<Record<string, unknown>> {
    return organizePayload(this.scope, request);
  }
}

markRemote(InputPolishRemoteService.prototype, "context");
markRemote(InputPolishRemoteService.prototype, "model");
markRemote(InputPolishRemoteService.prototype, "organize");

/** 注册这组远端方法（构造即注册）；替身上下文没有注册口时只少掉这一栏。 */
export function installInputPolishRemote(ctx: Context, scope: RemoteScope): boolean {
  if (!isRecord(ctx) || !isRecord(ctx.reflect) || typeof ctx.reflect.provide !== "function") {
    return false;
  }
  // oxlint-disable-next-line eslint/no-new -- 构造即注册；Service 构造只读 reflect/provide
  new InputPolishRemoteService(ctx, scope);
  return true;
}

/**
 * 单实例锁的服务名。取包名形态而**不带随机后缀**：名字必须每一份实例都算出同一个串才可能
 * 互斥，随机后缀等于谁都能抢到。判据与边界见 shared 的 lib/instance-lock 头注释。
 */
const INSTANCE_LOCK_KEY = "dsh-input-polish/instance";

/** settings 注册的占位清理（无额外拆卸动作，注册随插件生命周期存续）。 */
function noopDisposer(): void {
  /* 占位：无需清理 */
}

/** host apply：登记设置页策略 + 注册官方 Remote 服务（注入子上下文，卸载即撤）。
 *  配置是**隐式注册**的（导出的 Config + 字段上的 .volatile()），本函数
 *  不再向 settings 注册任何东西；配置值由 cordis 校验并填过默认后按 volatile 引用交进来
 *  （第二参数 config），读当前值一律 `.get()`。 */
export function apply(ctx: Context, config: Config): void {
  // 抢单实例锁：抢不到说明同一作用域里已经有一份在册（market 热挂 + bundle 层双路径），
  // 那一份已经把 Remote 面上齐了，本份再注册一遍不可能成功，只会把 fiber 打成 failed。
  // 放在最前面：让路那一份不该读配置、不该建任何东西。`get` 要箭头包一层（成员的 `this`
  // 不能丢），`reflect` 整个传对象本身 —— 再包一层 `{ provide }` 会让「这台上下文根本没有
  // 注册口」伪装成「有注册口但 provide 抛错」，让路判据当场误判而把插件整个关掉。
  // `get` 也过守卫：本包的 apply 契约是「上下文只给了一半也不炸」（settings/agents 缺席都走
  // 降级），所以这里不能假设 ctx.get 一定在；没有 get 面就等于「这台上下文没有注册口」，
  // claimInstance 会按能力缺席放行，功能照常装配。
  const lockContext = {
    get: (name: string): unknown => (isServiceGetter(ctx) ? ctx.get(name) : undefined),
    reflect: ctx.reflect,
  };
  if (!claimInstance(lockContext, INSTANCE_LOCK_KEY)) {
    console.warn(
      "[dsh-input-polish] 检测到本插件已在同一作用域内装载：本次装配让路，润色服务由在册的那一份提供。",
    );
    return;
  }
  // ctx.get 经守卫取服务（替代 `ctx as unknown as { get }`：把 getter 抽成独立
  // 函数，避免 Context 交集让 `.get` 回落 any → no-unsafe-assignment）。
  const getService = (name: string): unknown => {
    // 单 return 满足 consistent-return；守卫不通过时 result 保持 undefined。
    let result: unknown;
    if (isServiceGetter(ctx)) {
      result = ctx.get(name);
    }
    return result;
  };
  // host 文案的语言：每次取表时现读官方 locale 命名空间（用户在「设置 → 常规」改语言后，
  // 下一个请求即切文案；不重启、也不加本插件自己的 locale 设置项）。跨命名空间读只剩
  // describe() 一条路：全部条目的表单投影里挑 ns === 'locale' 那条的 value。
  // 没装官方 locale 插件（该条目未被投影）或 settings 形状不符 → 取到 undefined →
  // resolveLocalePreference 落中文默认，不抛。
  // describe() 也是迁移后**唯一还会抛**的宿主调用点（旧的 settings.register 已消失），
  // 而它落在每个请求的取表路径上：不兜住就是把一句没来由的 500 甩回界面，与文件头
  // "插件不炸"的承诺相反 → 大声 error 后回落中文默认（同类插件对同一个调用用同一种做法）。
  const localeMessages = (): HostMessages => {
    const { value: described } = localeSettingsOf(getService("settings"));
    return messagesFor(HOST_MESSAGES, resolveLocalePreference(described));
  };
  // 页面策略：沿用上游：本包自己声明页面策略，别让宿主再生成一份自动表单页。
  // ctx.inject(['settings']) 保证回调只在 settings 就绪时运行、且随该服务重新装配重跑
  // （configure 对同一 fiber 重复登记会抛），效应挂在注入子上下文的 effect 上以便随之回收；
  // owner 必须显式带**本插件** fiber（缺省是 settings 服务自己的 fiber，传错就等于给别人的页面定策略）。
  // 服务仍经 getService + 形状守卫取（与 localeMessages 同一判据，src 侧不开断言）。
  ctx.inject(["settings"], (child) => {
    child.effect(() => {
      const rawSettings = getService("settings");
      const settings = isSettingsService(rawSettings) ? rawSettings : undefined;
      if (settings === undefined) {
        console.warn(
          "[dsh-input-polish] settings 服务不可用：页面策略未登记（宿主会按 Config 自动生成表单页）",
        );
        return noopDisposer;
      }
      return settings.configure({ auto: false }, ctx.fiber);
    }, "dsh-input-polish: settings presentation");
  });
  // 这些方法走官方 Typert Remote：经注入子上下文注册。没有 remote 网关的宿主读不到数据那一栏，
  // 输入框润色本身只依赖 settings 与 fs，照常可用。
  // 各服务经惰性 getter + 形状守卫投影（服务可能晚于本条目就绪；替代 `svc.get(...) as X`）。
  // 部署值：每次请求现读（volatile 位 .get()；非 volatile 位直读普通值）。
  const limitsOfConfig = (): RouteLimits => ({
    organizeTimeoutMs: config.organizeTimeoutMs.get(),
    maxSnippetBytes: config.maxSnippetBytes,
    readConcurrency: config.readConcurrency,
  });
  const deps: RouteDeps = {
    sessions: () => {
      const service = getService("sessions");
      return isSessionsService(service) ? service : undefined;
    },
    workingDirectory: () => workingDirectoryOf(getService("workingDirectory")),
    fs: () => {
      const service = getService("fs");
      return isFsService(service) ? service : undefined;
    },
    llm: () => {
      const service = getService("llm");
      return isLlmService(service) ? service : undefined;
    },
    agentDefaultModel: () => {
      const service = getService("agentDefaultModel");
      return isAgentDefaultModel(service) ? service : undefined;
    },
    agents: () => {
      const service = getService("agents");
      return isAgentsService(service) ? service : undefined;
    },
    // 部署值：每次请求现读（volatile 位 .get()；非 volatile 位直读普通值）。
    limits: limitsOfConfig,
    recentTurnsBudget: () => ({
      maxMessages: config.maxRecentTurns,
      maxBytes: config.maxRecentTurnsBytes,
      maxTurnBytes: config.maxRecentTurnBytes,
    }),
    modelOverride: () => ({
      provider: config.organizeProvider.get(),
      model: config.organizeModel.get(),
      reasoningEffort: config.organizeReasoningEffort.get(),
    }),
  };
  const scope: RemoteScope = {
    deps,
    messagesOf: localeMessages,
    limitsOf: () => sanitizeLimits(limitsOfConfig()),
    // 进程级观测器：同一 apply/scope 内的多次调用共享；每次 apply 新建，不跨装配污染。
    observer: new UsageMonitor(),
  };
  // 直接在本插件上下文注册：alpha.2 的 `inject` 子 fiber 是异步激活的，
  // `await ctx.plugin()` 返回时子作用域尚未提供该服务；网关在启动后查询会晚一拍，
  // 但测试与「apply 返回即可用」的契约不能靠这一拍。构造即注册，卸载随本 fiber 撤。
  installInputPolishRemote(ctx, scope);
}
