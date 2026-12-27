// src/ui-messages.ts —— 输入框润色按钮、占位提示与设置卡的界面文案字典（中英双语）。
//
// 键集一致由 tsc 保证：zh / en 两份都标注同一个 UiMessages 接口，少键多键在编译期红。
// 注册与取值走官方 @deepseek-ai/dsh-client-locale 的**类型化** register（两语一次性交
// `Record<BuiltInLocaleId, LocaleDictOf<NS>>`）+ bind(ns)，语言切换由宿主驱动、无需重载
// 页面（见 client-entry.ts 的 apply）。
// 带变量的整句用官方 Translate 的 `{name}` 插值（宿主同语义），不再手工拼串。
//
// 覆盖面：输入框右侧「润色」dock 按钮、空输入框占位提示、设置卡与润色链路的错误文案
// （组件经注册项 `locale: NS` 声明拿框架合成的 `t` seat，注册 label 用 thunk 跟随
// 活动语言——见 client-entry.ts / settings-card.ts 的 apply）。刻意不进字典的两类：
//   - 喂给模型的目录摘要（formatContextSummary）：它是 prompt 的一段，翻译它等于改
//     模型看到的输入；
//   - 宿主回执携带的原文（ctxRes.error 等）：不翻译、作为 {message} 原样带出。
import type { TranslateNS as OfficialTranslateNS } from "@deepseek-ai/dsh-client-ui-slots/client";
import type { MessagesCatalog } from "@jayyuen66/dsh-plugin-shared/client";

/** 本包润色按钮与占位提示的全部界面文案。 */
export interface UiMessages {
  /** dock 注册项 label：「润色」按钮。 */
  readonly dockOrganizeEntry: string;
  /** 空输入框的占位提示（`conversation.input.placeholder`）。 */
  readonly inputPlaceholder: string;
  /** 「润色」主键（空闲态）。 */
  readonly organizeIdle: string;
  /** 「润色」主键（请求中）。 */
  readonly organizeLoading: string;
  /** 「润色」主键（失败闪烁）。 */
  readonly organizeFailedShort: string;
  /** 「润色」按钮 title（空闲态）。 */
  readonly organizeIdleTitle: string;
  /** 「润色」失败时 title 前缀（后接错误摘要）。 */
  readonly organizeFailedTitle: string;
  /** 润色前置检查失败：目录上下文读取失败（{message} = 宿主原文，原样带出）。 */
  readonly organizeErrContextFailed: string;
  /** 润色前置检查失败：读取模型失败（{message} = 宿主原文）。 */
  readonly organizeErrModelFailed: string;
  /** 润色前置检查失败：输入框为空。 */
  readonly organizeErrEmpty: string;
  /** 润色请求超时（宿主端未在时限内回报）。 */
  readonly organizeErrTimeout: string;
  /** 润色链路兜底：宿主回执没带 error 字段时给 {message} 的占位原因。 */
  readonly organizeErrUnknownReason: string;
  /** 润色回执整体不是对象时的兜底错误。 */
  readonly organizeErrUnknown: string;
  /** 「润色」主键的 aria-label。 */
  readonly organizeMainAria: string;
  /** 润色成功但输入框动作缺失时抛出的错误（会闪烁在按钮上）。 */
  readonly organizeWriteBackUnavailable: string;
  /** 润色结果因 `draftRev` 变化或会话切换而没有写回时的错误。 */
  readonly organizeWriteBackStale: string;
  /** 「润色」按钮 title（输入框处于提交期，输入区只读）。 */
  readonly organizeBusyTitle: string;
  /** 上次润色读数片段：首个 reasoning delta 的耗时。 */
  readonly organizeUsageFirstReasoning: string;
  /** 上次润色读数片段：首个正文 text delta 的耗时。 */
  readonly organizeUsageFirstText: string;
  /** 上次润色读数片段：本次调用总耗时。 */
  readonly organizeUsageTotal: string;
  /** 上次润色读数片段：prompt token 数（可用时）。 */
  readonly organizeUsageInputTokens: string;
  /** 上次润色读数的 title / aria-label（{text} = 已拼好的读数片段）。 */
  readonly organizeUsageTitle: string;
  /** 观测图标按钮的 aria-label：查看上次润色过程。 */
  readonly organizeUsageOpen: string;
  /** 观测弹层标题。 */
  readonly organizeUsageHeading: string;
  /** 观测弹层脚注：首 token 与总耗时的口径。 */
  readonly organizeUsageNote: string;
  /** 设置卡：模型覆盖小节标题。 */
  readonly settingsModelTitle: string;
  /** 设置卡：模型覆盖小节说明。 */
  readonly settingsModelHint: string;
  /** 设置卡：模型下拉标签。 */
  readonly settingsModelLabel: string;
  /** 设置卡：模型下拉「跟随当前会话模型」选项。 */
  readonly settingsModelInherit: string;
  /** 设置卡：推理强度下拉标签。 */
  readonly settingsEffortLabel: string;
  /** 设置卡：推理强度下拉说明。 */
  readonly settingsEffortHint: string;
  /** 设置卡：推理强度下拉「跟随模型默认」选项。 */
  readonly settingsEffortInherit: string;
  /** 设置卡：模型目录加载中。 */
  readonly settingsModelLoading: string;
  /** 设置卡：模型目录加载失败。 */
  readonly settingsModelLoadFailed: string;
  /** 设置卡：重试模型目录。 */
  readonly settingsModelRetry: string;
  /** 设置卡：模型目录为空。 */
  readonly settingsModelEmpty: string;
  /** 设置卡：部分模型提供方加载失败。 */
  readonly settingsModelPartial: string;
  /** 设置卡：配置快照读取中。 */
  readonly settingsLoading: string;
  /** 设置卡：配置快照不可用。 */
  readonly settingsUnavailable: string;
  /** 设置卡：保存按钮。 */
  readonly settingsSave: string;
  /** 设置卡：保存中。 */
  readonly settingsSaving: string;
  /** 设置卡：撤销草稿。 */
  readonly settingsRevert: string;
  /** 设置卡：有未保存修改的状态文案。 */
  readonly settingsDirty: string;
  /** 设置卡：无未保存修改的状态文案。 */
  readonly settingsClean: string;
  /** 设置卡：配置只读状态文案。 */
  readonly settingsReadOnly: string;
  /** 设置卡：保存失败前缀。 */
  readonly settingsSaveFailed: string;
  /** 设置卡：宿主拒绝配置写入。 */
  readonly settingsSaveRejected: string;
}

/**
 * 本包的文案命名空间 merge 进官方的 `LocaleNamespaceMap`（installed
 * `dsh-client-ui-slots/lib/types/client/index.d.ts`「Dictionary owners extend via declaration
 * merging (exactly like SlotMap)」）。这不是美化：不 merge 时 `ctx.locale.bind(NS)` 只能
 * 落到官方那条**未类型化**重载（返回 `Translate<string>`），按钮要的窄键集 `t` 就无官方
 * 来源，本地只好手写一份同构签名。
 * ⚠ interface 键位必须是字面量，故用下面的等式常量把它与 client-entry.ts 的 `NS` 钉住。
 */
declare module "@deepseek-ai/dsh-client-ui-slots/client" {
  interface LocaleNamespaceMap {
    /** 本包润色按钮与占位提示的全部界面文案键。 */
    "dsh-input-polish": keyof UiMessages;
  }
}

/** 编译期契约：merge 里写死的命名空间键（`Translate` 由它取键集）就是按钮注册项的条目 id。 */
const LOCALE_NS_KEY = "dsh-input-polish" as const;

/**
 * 本源只以**类型**形态对外流通：`client-entry.ts` 的 `const NS: LocaleNs = "dsh-input-polish"` 把条目
 * id 钉在本源上（分叉即编译期红），而产物漂移检查仍要按字面量形状从 bundle 里抓 `NS`，所以那里
 * 保留字面量、只加类型标注——值导出不必存在（用例侧同理：要断言运行时那串就写字面量）。
 */
export type LocaleNs = typeof LOCALE_NS_KEY;

/**
 * 按钮取文案的函数形状：官方 `TranslateNS<N> = Translate<LocaleKeysOf<N>>`（installed
 * `dsh-client-ui-slots/lib/types/client/index.d.ts`，而 `Translate<K> =
 * (key: K, params?: Record<string, unknown>) => string`，同文件）。函数类型归官方，
 * 键集就是上面 merge 的 `keyof UiMessages`（外加官方 `LocaleKeysOf` 一并放行的
 * `common` 命名空间键——那是宿主查不到键时的回落，运行时行为见其 `lookup`）。
 */
export type Translate = OfficialTranslateNS<typeof LOCALE_NS_KEY>;

export const UI_MESSAGES: MessagesCatalog<UiMessages> = {
  zh: {
    dockOrganizeEntry: "润色",
    inputPlaceholder: "输入消息，或先写下草稿；✦ 一键润色可把输入框内容整理得更通顺。",
    organizeIdle: "一键润色",
    organizeLoading: "润色中",
    organizeFailedShort: "失败",
    organizeIdleTitle: "结合当前目录与最近对话润色输入框内容",
    organizeFailedTitle: "润色失败：{message}",
    organizeErrContextFailed: "目录上下文读取失败：{message}",
    organizeErrModelFailed: "读取模型失败：{message}",
    organizeErrEmpty: "输入框为空，无内容可润色",
    organizeErrTimeout: "润色请求超时：宿主没有在时限内回报结果",
    organizeErrUnknownReason: "未知错误",
    organizeErrUnknown: "润色失败（未知错误）",
    organizeMainAria: "润色输入框内容",
    organizeWriteBackUnavailable: "输入框动作不可用，无法写回",
    organizeWriteBackStale: "输入框内容已变化，润色结果未写回",
    organizeBusyTitle: "输入框正在提交，暂不能润色",
    organizeUsageFirstReasoning: "思考首 token {ms}",
    organizeUsageFirstText: "正文首 token {ms}",
    organizeUsageTotal: "总耗时 {ms}",
    organizeUsageInputTokens: "输入 {tokens} tokens",
    organizeUsageTitle: "上次润色：{text}",
    organizeUsageOpen: "查看上次润色过程",
    organizeUsageHeading: "上次润色的过程信息",
    organizeUsageNote: "首 token 从开始排流计时；总耗时不含预检与前端往返。",
    settingsModelTitle: "润色模型",
    settingsModelHint: "可选。默认跟随当前会话的模型与推理强度；覆盖后仅影响本插件的润色请求。",
    settingsModelLabel: "模型",
    settingsModelInherit: "跟随当前会话模型",
    settingsEffortLabel: "推理强度",
    settingsEffortHint: "可选。留空使用模型默认强度；只覆盖强度时沿用当前会话或所选模型。",
    settingsEffortInherit: "跟随模型默认（不覆盖）",
    settingsModelLoading: "正在加载可用模型…",
    settingsModelLoadFailed: "模型列表加载失败",
    settingsModelRetry: "重试",
    settingsModelEmpty: "没有可用模型",
    settingsModelPartial: "部分模型提供方加载失败",
    settingsLoading: "正在读取配置…",
    settingsUnavailable: "配置暂不可用",
    settingsSave: "保存",
    settingsSaving: "保存中…",
    settingsRevert: "撤销",
    settingsDirty: "有未保存的修改",
    settingsClean: "没有未保存的修改",
    settingsReadOnly: "配置当前不可写",
    settingsSaveFailed: "保存失败",
    settingsSaveRejected: "宿主拒绝了配置写入",
  },
  en: {
    dockOrganizeEntry: "Polish",
    inputPlaceholder:
      "Type a message, or draft something first; ✦ Polish can tidy up your input draft.",
    organizeIdle: "Polish",
    organizeLoading: "Polishing",
    organizeFailedShort: "Failed",
    organizeIdleTitle:
      "Polish the input-box content against the current directory and recent conversation",
    organizeFailedTitle: "Polish failed: {message}",
    organizeErrContextFailed: "Failed to read the directory context: {message}",
    organizeErrModelFailed: "Failed to read the model: {message}",
    organizeErrEmpty: "The input box is empty; nothing to polish",
    organizeErrTimeout: "Polish request timed out: the host did not reply in time",
    organizeErrUnknownReason: "unknown error",
    organizeErrUnknown: "Polish failed (unknown error)",
    organizeMainAria: "Polish the input-box content",
    organizeWriteBackUnavailable: "Input-box actions unavailable; cannot write back",
    organizeWriteBackStale: "The input box changed; the polished text was not applied",
    organizeBusyTitle: "The input box is submitting; cannot polish right now",
    organizeUsageFirstReasoning: "first thinking token {ms}",
    organizeUsageFirstText: "first text token {ms}",
    organizeUsageTotal: "total {ms}",
    organizeUsageInputTokens: "input {tokens} tokens",
    organizeUsageTitle: "Last polish: {text}",
    organizeUsageOpen: "View the last polish observation",
    organizeUsageHeading: "Last polish process",
    organizeUsageNote:
      "First-token times start at stream drain; total excludes prechecks and the client round-trip.",
    settingsModelTitle: "Polish model",
    settingsModelHint:
      "Optional. By default polish follows the current session model and reasoning effort; overrides affect only this plugin's polish requests.",
    settingsModelLabel: "Model",
    settingsModelInherit: "Follow current session model",
    settingsEffortLabel: "Reasoning effort",
    settingsEffortHint:
      "Optional. Leave empty to use the model's default effort; an effort-only override applies to the inherited or selected model.",
    settingsEffortInherit: "Follow model default (no override)",
    settingsModelLoading: "Loading available models…",
    settingsModelLoadFailed: "Failed to load the model list",
    settingsModelRetry: "Retry",
    settingsModelEmpty: "No models available",
    settingsModelPartial: "Some model providers failed to load",
    settingsLoading: "Loading configuration…",
    settingsUnavailable: "Configuration is currently unavailable",
    settingsSave: "Save",
    settingsSaving: "Saving…",
    settingsRevert: "Discard",
    settingsDirty: "Unsaved changes",
    settingsClean: "No unsaved changes",
    settingsReadOnly: "Configuration is read-only",
    settingsSaveFailed: "Save failed",
    settingsSaveRejected: "The host rejected the configuration write",
  },
};
