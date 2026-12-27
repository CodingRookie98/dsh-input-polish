import { createElement, useEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
// 润色时限的取值与夹位（连同「为什么必须夹」的证据）唯一来源在 client-timeouts.ts。
import { organizeFetchTimeoutMs, rawOrganizeTimeoutMsOf } from "./client-timeouts.ts";
import { UI_MESSAGES } from "./ui-messages.ts";
import type { LocaleNs, Translate, UiMessages } from "./ui-messages.ts";
import type { Context } from "@deepseek-ai/cordis";
import type { BuiltInLocaleId } from "@deepseek-ai/dsh-client-locale/client";
import type { InputActions, InputState } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { SlotRegistry } from "@deepseek-ai/dsh-client-ui-renderer/client";
import type { LocaleDictOf } from "@deepseek-ai/dsh-client-ui-slots/client";
import type { ConfigForm, ConfigFormSnapshot } from "@deepseek-ai/dsh-client-ui-settings/client";
import { errorText, isRecord, raceTimeout } from "@jayyuen66/dsh-plugin-shared/client";
import { hasDraftFace, useWriteBack } from "./input-writeback.ts";
import { INPUT_POLISH_NAMESPACE, createInputPolishReader } from "./remote.ts";
import type { InputPolishReader } from "./remote.ts";
import { SettingsCard, createModelCatalogLoader, settingsStore } from "./settings-card.ts";
import type { SettingsStore } from "./settings-card.ts";
import type { ModelCatalogState } from "./model-catalog.ts";
import { fitContextSummary } from "./context-budget.ts";

const NS: LocaleNs = "dsh-input-polish";
/** 构建器从本声明读包名，核对模块表键与 package.json.name 同源（build-client.mjs verifyName）。 */
export const BUNDLE_PKG = "dsh-input-polish";

const ERROR_FLASH_MS = 4000;
/** 除润色之外的调用的等待上限。润色那一发有自己的超时（来自配置项的 organizeTimeoutMs）。 */
const REMOTE_TIMEOUT_MS = 125_000;

const SLOT_INPUT_RIGHT = "conversation.input.right";
/** 空输入框里的非交互提示；chain 槽，首个 `select` 非空者接管。 */
const SLOT_INPUT_PLACEHOLDER = "conversation.input.placeholder";
/** 插件详情页的 bundle 配置位：设置卡只在这里出现（不是独立的设置页）。 */
const SLOT_BUNDLE_CONFIG = "plugins.bundle.config";

// ── 读取方法载荷类型（与 host.ts 契约一致）────────────────────────────────────

export interface DirEntryView {
  name: string;
  isDir: boolean;
  sizeBytes: number;
  snippet?: string;
}

export interface ContextResponse {
  ok: boolean;
  error?: string;
  cwd?: string;
  truncated?: boolean;
  entries?: DirEntryView[];
}

export interface OrganizeResponse {
  ok: boolean;
  error?: string;
  content?: string;
  /** 刚结束的那次调用的延迟摘要；旧宿主或自定义观察者可缺席。 */
  observation?: OrganizeObservation;
}

export interface OrganizeObservation {
  durationMs: number;
  firstTextDeltaMs?: number;
  firstReasoningDeltaMs?: number;
  promptTokens?: number;
}

interface ModelResponse {
  ok: boolean;
  error?: string;
  provider?: string;
  model?: string;
  reasoningEffort?: string;
}

function parseDirEntry(raw: unknown): DirEntryView {
  const rec = isRecord(raw) ? raw : {};
  const { name, isDir, sizeBytes, snippet } = rec;
  return {
    name: typeof name === "string" ? name : "",
    isDir: isDir === true,
    sizeBytes: typeof sizeBytes === "number" ? sizeBytes : 0,
    ...(typeof snippet === "string" ? { snippet } : {}),
  };
}

/** 可选字符串位的窄化（`error`/`cwd`/`content` 等共用一条）。 */
function optionalString(rec: Record<string, unknown>, key: string): string | undefined {
  const value = rec[key];
  return typeof value === "string" ? value : undefined;
}

function optionalNonNegativeInteger(rec: Record<string, unknown>, key: string): number | undefined {
  const value = rec[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** 有值才铺开成对象成员；无值时铺 `{}`，于是「缺席」与「显式 undefined」在形状上一致。
 *
 * 抽出来是因为各解析器多处同形展开，逐处写 `...(x === undefined ? {} : {k: x})`
 * 既占行又容易漏掉某一位（漏一位 = 那个字段被静默丢掉）。 */
function spreadIfDefined(value: string | undefined, key: string): Record<string, string> {
  return value === undefined ? {} : { [key]: value };
}

// wire 解析器导出给集成层（test/integration/roundtrip.test.ts）：它们判的是
// 「host 交来的 JSON 形状 → client 视图」这一整条边界，只有拿**真回执**喂进来才算验过，
// 在单元测试里用自造 body 喂它，等于让写解析器的人自己出考卷。
export function parseContextResponse(raw: unknown): ContextResponse {
  const rec = isRecord(raw) ? raw : {};
  const { ok, truncated, entries } = rec;
  const parsedEntries: DirEntryView[] | undefined = Array.isArray(entries)
    ? entries.map((entry) => parseDirEntry(entry))
    : undefined;
  return {
    ok: ok === true,
    ...spreadIfDefined(optionalString(rec, "error"), "error"),
    ...spreadIfDefined(optionalString(rec, "cwd"), "cwd"),
    ...(truncated === true ? { truncated: true } : {}),
    ...(parsedEntries === undefined ? {} : { entries: parsedEntries }),
  };
}

function parseModelResponse(raw: unknown): ModelResponse {
  const rec = isRecord(raw) ? raw : {};
  return {
    ok: rec["ok"] === true,
    ...spreadIfDefined(optionalString(rec, "error"), "error"),
    ...spreadIfDefined(optionalString(rec, "provider"), "provider"),
    ...spreadIfDefined(optionalString(rec, "model"), "model"),
    ...spreadIfDefined(optionalString(rec, "reasoningEffort"), "reasoningEffort"),
  };
}

function parseOrganizeObservation(raw: unknown): OrganizeObservation | undefined {
  const rec = isRecord(raw) ? raw : {};
  const durationMs = optionalNonNegativeInteger(rec, "durationMs");
  let result: OrganizeObservation | undefined;
  if (durationMs !== undefined) {
    const firstTextDeltaMs = optionalNonNegativeInteger(rec, "firstTextDeltaMs");
    const firstReasoningDeltaMs = optionalNonNegativeInteger(rec, "firstReasoningDeltaMs");
    const promptTokens = optionalNonNegativeInteger(rec, "promptTokens");
    result = {
      durationMs,
      ...(firstTextDeltaMs === undefined ? {} : { firstTextDeltaMs }),
      ...(firstReasoningDeltaMs === undefined ? {} : { firstReasoningDeltaMs }),
      ...(promptTokens === undefined ? {} : { promptTokens }),
    };
  }
  return result;
}

export function parseOrganizeResponse(raw: unknown): OrganizeResponse {
  const rec = isRecord(raw) ? raw : {};
  const observation = parseOrganizeObservation(rec["observation"]);
  return {
    ok: rec["ok"] === true,
    ...spreadIfDefined(optionalString(rec, "error"), "error"),
    ...spreadIfDefined(optionalString(rec, "content"), "content"),
    ...(observation === undefined ? {} : { observation }),
  };
}

export function formatContextSummary(resp: ContextResponse): string {
  const entries = resp.entries ?? [];
  const lines: string[] = [`当前目录: ${resp.cwd ?? "(未提供)"}`];
  const files = entries.filter((entry) => !entry.isDir);
  const dirs = entries.filter((entry) => entry.isDir);
  lines.push(`文件 ${files.length} 个, 目录 ${dirs.length} 个`);
  if (resp.truncated === true) {
    lines.push("（以上条目按上限截断，目录树并未完整列出，勿据此判断文件不存在）");
  }
  for (const dir of dirs) {
    lines.push(`📁 ${dir.name}/`);
  }
  for (const file of files) {
    const size =
      file.sizeBytes > 1024 ? `${(file.sizeBytes / 1024).toFixed(1)}KB` : `${file.sizeBytes}B`;
    let line = `📄 ${file.name} (${size})`;
    if (file.snippet !== undefined && file.snippet.length > 0) {
      line += `   ↳ ${file.snippet.replaceAll("\n", " ")}`;
    }
    lines.push(line);
  }
  return fitContextSummary(lines).text;
}

let inputPolishReader: InputPolishReader | undefined;

/** 导出仅供单测：不经过 apply 的纯读取方法用例直接注入替身。 */
export function setInputPolishReader(reader: InputPolishReader | undefined): void {
  inputPolishReader = reader;
}

function requireReader(): InputPolishReader {
  if (inputPolishReader === undefined) {
    throw new Error(`远程读面不可用：宿主网关没有挂上 ${INPUT_POLISH_NAMESPACE}`);
  }
  return inputPolishReader;
}

/**
 * 润色链路里由客户端自己产生的错误：messageKey 指向 ui-messages 的键，捕获侧用当前
 * 语言的 t 渲染成 tooltip——把文案直接写进 Error.message 会让英文界面看到硬编码中文。
 * 宿主回执携带的原文（ctxRes.error / modelRes.error）不翻译，作为 {message} 原样带出。
 */
class LocalizedOrganizeError extends Error {
  public readonly messageKey: keyof UiMessages;
  public readonly params: Record<string, unknown>;

  public constructor(messageKey: keyof UiMessages, params: Record<string, unknown> = {}) {
    super(messageKey);
    this.name = "LocalizedOrganizeError";
    this.messageKey = messageKey;
    this.params = params;
  }
}

/** 客户端的超时只影响等待：宿主侧的润色超时仍由它自己的 AbortController 收尾。
 *  竞速骨架由 shared 的 `raceTimeout` 收编；拒绝值走 LocalizedOrganizeError——界面按当前
 *  语言渲染，不再把中文硬编码漏进英文界面，文案属领域判断留在回调里。 */
async function within<Value>(pending: Promise<Value>, timeoutMs: number): Promise<Value> {
  return raceTimeout(pending, timeoutMs, () => new LocalizedOrganizeError("organizeErrTimeout"));
}

function assertOrganizeReady(
  ctxRes: ContextResponse,
  modelRes: ModelResponse,
  prompt: string,
  unknownReason: string,
): void {
  if (!ctxRes.ok) {
    throw new LocalizedOrganizeError("organizeErrContextFailed", {
      message: ctxRes.error ?? unknownReason,
    });
  }
  if (!modelRes.ok || modelRes.provider === undefined || modelRes.model === undefined) {
    throw new LocalizedOrganizeError("organizeErrModelFailed", {
      message: modelRes.error ?? unknownReason,
    });
  }
  if (prompt.trim().length === 0) {
    throw new LocalizedOrganizeError("organizeErrEmpty");
  }
}

async function requestOrganize(args: {
  ctxRes: ContextResponse;
  prompt: string;
  sessionId: string;
  timeoutMs: number;
}): Promise<OrganizeResponse & { content: string }> {
  const { ctxRes, prompt, sessionId, timeoutMs } = args;
  const entriesSummary = formatContextSummary(ctxRes);
  const organized = await within(
    requireReader().organize({
      sessionId,
      prompt,
      entriesSummary,
    }),
    timeoutMs,
  );
  const orgRes = parseOrganizeResponse(organized);
  if (!orgRes.ok || orgRes.content === undefined) {
    throw orgRes.error === undefined
      ? new LocalizedOrganizeError("organizeErrUnknown")
      : new Error(orgRes.error);
  }
  return { ...orgRes, content: orgRes.content };
}

async function runOrganizeFlow(args: {
  prompt: string;
  sessionId: string;
  timeoutMs: number;
  unknownReason: string;
}): Promise<OrganizeResponse & { content: string }> {
  const reader = requireReader();
  const [ctxRaw, modelRaw] = await Promise.all([
    within(reader.context(args.sessionId), REMOTE_TIMEOUT_MS),
    within(reader.model(args.sessionId), REMOTE_TIMEOUT_MS),
  ]);
  const ctxRes = parseContextResponse(ctxRaw);
  const modelRes = parseModelResponse(modelRaw);
  assertOrganizeReady(ctxRes, modelRes, args.prompt, args.unknownReason);
  return requestOrganize({
    ctxRes,
    prompt: args.prompt,
    sessionId: args.sessionId,
    timeoutMs: args.timeoutMs,
  });
}

// ── 润色时限：最小配置表单投影 ──────────────────────────────────────────────

export type EntryForm = ConfigForm<Record<string, unknown>>;

type FormSnapshot = ConfigFormSnapshot<Record<string, unknown>>;

export interface OrganizeSnapshot {
  readonly organizeTimeoutMs: number | undefined;
}

export interface OrganizeStore {
  readonly getSnapshot: () => OrganizeSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
}

/** `ConfigForm` 快照 → 润色唯一的配置投影：`organizeTimeoutMs`。
 *
 * 投影与官方快照按身份缓存：同一次快照换代返回同一份对象，`useSyncExternalStore`
 * 要求 getSnapshot 稳定；`value` 缺席时按空对象交给 `rawOrganizeTimeoutMsOf` 回落默认。 */
export function organizeStore(scope: EntryForm): OrganizeStore {
  let cachedRaw: FormSnapshot | null = null;
  let cachedView: OrganizeSnapshot = { organizeTimeoutMs: undefined };
  return {
    getSnapshot() {
      const snap = scope.getSnapshot();
      if (snap === cachedRaw) {
        return cachedView;
      }
      cachedRaw = snap;
      cachedView = { organizeTimeoutMs: rawOrganizeTimeoutMsOf(snap.value ?? {}) };
      return cachedView;
    },
    subscribe(listener) {
      return scope.subscribe(listener);
    },
  };
}

// ── 组件 props（框架注入的 standard kit 子集，形状全部取自官方声明）───────────

export interface KitProps {
  t: Translate;
  useCard: <TResult>(selector: (snap: OrganizeSnapshot) => TResult) => TResult;
  useInput?: <TResult>(
    selector: (state: Pick<InputState, "draft" | "draftRev" | "phase">) => TResult,
  ) => TResult;
  inputActions?: Pick<InputActions, "setDraft">;
  sessionId?: string;
}

// ── 图标 ───────────────────────────────────────────────────────────────────
function svgPathProps(dValue: string): Record<string, string | number> {
  const entries: [string, string | number][] = [
    ["d", dValue],
    ["fill", "none"],
    ["stroke", "currentColor"],
    ["strokeWidth", 1.5],
    ["strokeLinecap", "round"],
  ];
  return Object.fromEntries(entries);
}

function svgSpinProps(): Record<string, string | number> {
  const entries: [string, string | number][] = [
    ["cx", 7],
    ["cy", 7],
    ["r", 5.5],
    ["fill", "none"],
    ["stroke", "currentColor"],
    ["strokeWidth", 1.5],
    ["strokeDasharray", "26 10"],
    ["strokeLinecap", "round"],
  ];
  return Object.fromEntries(entries);
}

function TidyIcon(): ReactNode {
  return createElement(
    "svg",
    { width: 14, height: 14, viewBox: "0 0 14 14", "aria-hidden": true },
    // 主钮前缀是「✦」，不是折叠箭头——折叠箭头会让人误以为还有下拉菜单。
    createElement("path", {
      // oxlint-disable-next-line eslint/id-length -- SVG path 的 DOM 属性名固定是 `d`
      d: "M7 1.6l1.45 3.95L12.4 7 8.45 8.45 7 12.4 5.55 8.45 1.6 7l3.95-1.45Z",
      fill: "currentColor",
      stroke: "none",
    }),
  );
}

function SpinIcon(): ReactNode {
  return createElement(
    "svg",
    { width: 14, height: 14, viewBox: "0 0 14 14", "aria-hidden": true, className: "dpi-spin" },
    createElement("circle", svgSpinProps()),
  );
}

function FailIcon(): ReactNode {
  return createElement(
    "svg",
    { width: 14, height: 14, viewBox: "0 0 14 14", "aria-hidden": true },
    createElement("path", svgPathProps("M3 3l8 8M11 3l-8 8")),
  );
}

function InfoIcon(): ReactNode {
  return createElement(
    "svg",
    { width: 14, height: 14, viewBox: "0 0 14 14", "aria-hidden": true },
    createElement("circle", {
      cx: 7,
      cy: 7,
      // oxlint-disable-next-line eslint/id-length -- SVG 圆的半径属性名固定是 r
      r: 5.5,
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.5,
    }),
    createElement("path", svgPathProps("M7 6.3v3.2M7 4.1v.4")),
  );
}

// ── 容器（槽 occupant，收 standard kit props）─────────────────────────────

type OrganizeRun = () => Promise<void>;

interface OrganizeRunArgs {
  readonly t: Translate;
  readonly loading: boolean;
  /** 同步的在途标记：`loading` 要等一次重渲染才生效，同一轮事件里两次点击读到的都还是 false。 */
  readonly inFlight: RefObject<boolean>;
  readonly seq: RefObject<number>;
  readonly prompt: string;
  readonly sessionId: string;
  readonly timeoutMs: number;
  readonly setLoading: (value: boolean) => void;
  readonly setFailed: (value: string | undefined) => void;
  readonly setObservation: (value: OrganizeObservation | undefined) => void;
  readonly flashTimer: RefObject<ReturnType<typeof setTimeout> | null>;
  readonly writeDraft: (content: string) => void;
}

async function runOrganizeClick(args: OrganizeRunArgs): Promise<void> {
  const {
    t,
    loading,
    inFlight,
    seq,
    prompt,
    sessionId,
    timeoutMs,
    setLoading,
    setFailed,
    setObservation,
    flashTimer,
    writeDraft,
  } = args;
  if (loading || inFlight.current) {
    return;
  }
  // 先置位再 await：`loading` 只是排了一次重渲染，同一轮事件里的第二次点击读到的仍是旧值，
  // 两道门都拦不住，于是第二发请求真的打到宿主——模型侧已经计费，而用户只看到一份结果。
  inFlight.current = true;
  seq.current += 1;
  const mySeq = seq.current;
  setLoading(true);
  setFailed(undefined);
  setObservation(undefined);
  try {
    const result = await runOrganizeFlow({
      prompt,
      sessionId,
      timeoutMs,
      unknownReason: t("organizeErrUnknownReason"),
    });
    if (seq.current !== mySeq) {
      return;
    }
    writeDraft(result.content);
    setObservation(result.observation);
  } catch (error) {
    if (seq.current !== mySeq) {
      return;
    }
    setFailed(
      error instanceof LocalizedOrganizeError
        ? t(error.messageKey, error.params)
        : errorText(error),
    );
    if (flashTimer.current !== null) {
      clearTimeout(flashTimer.current);
    }
    flashTimer.current = setTimeout(() => {
      setFailed(undefined);
    }, ERROR_FLASH_MS);
  } finally {
    inFlight.current = false;
    if (seq.current === mySeq) {
      setLoading(false);
    }
  }
}

/** 毫秒数转紧凑可读文案：<1s 用 ms，<60s 用 s，再长用 m；只用于 UI 观测读数。 */
export function formatObservationMs(ms: number): string {
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/** 上次成功润色的观测读数：弹层逐行文本、拼接摘要与悬停 title（「上次润色：…」）。 */
export function observationTextOf(
  observation: OrganizeObservation,
  t: Translate,
): { text: string; title: string; lines: readonly string[] } {
  const parts: string[] = [];
  if (observation.firstReasoningDeltaMs !== undefined) {
    parts.push(
      t("organizeUsageFirstReasoning", {
        ms: formatObservationMs(observation.firstReasoningDeltaMs),
      }),
    );
  }
  if (observation.firstTextDeltaMs !== undefined) {
    parts.push(
      t("organizeUsageFirstText", { ms: formatObservationMs(observation.firstTextDeltaMs) }),
    );
  }
  parts.push(t("organizeUsageTotal", { ms: formatObservationMs(observation.durationMs) }));
  if (observation.promptTokens !== undefined) {
    parts.push(t("organizeUsageInputTokens", { tokens: String(observation.promptTokens) }));
  }
  const text = parts.join(" · ");
  return { text, title: t("organizeUsageTitle", { text }), lines: parts };
}

/** 按钮旁的观测入口：info 图标（summary 的 title 悬停预览）+ 点击展开的过程弹层。 */
function createUsageReadout(observation: OrganizeObservation, t: Translate): ReactNode {
  const usage = observationTextOf(observation, t);
  const lines = usage.lines.map((line, index) =>
    createElement("span", { className: "dpi-usage-line", key: `usage-${String(index)}` }, line),
  );
  const heading = createElement(
    "span",
    { className: "dpi-usage-heading" },
    t("organizeUsageHeading"),
  );
  const note = createElement("span", { className: "dpi-usage-note" }, t("organizeUsageNote"));
  const panel = createElement(
    "span",
    { className: "dpi-usage-panel", "data-field": "dpi-usage-panel" },
    heading,
    ...lines,
    note,
  );
  const icon = createElement(InfoIcon);
  const summary = createElement(
    "summary",
    {
      className: "dpi-usage-trigger",
      "data-field": "dpi-usage-trigger",
      title: usage.title,
      "aria-label": t("organizeUsageOpen"),
    },
    icon,
  );
  return createElement(
    "details",
    { className: "dpi-usage", "data-field": "dpi-usage" },
    summary,
    panel,
  );
}

interface OrganizeUIView {
  t: Translate;
  errTitle: string;
  icon: ReactNode;
  label: string;
  state: string;
  errClass: string;
  loading: boolean;
  /** 宿主是否给了「把润色结果写回输入框」的手段（inputActions.setDraft）。 */
  canWrite: boolean;
  onRun: OrganizeRun;
}

/** 润色结果无处可写时的主按钮 title。 */
const NO_WRITE_BACK_TITLE_KEY = "organizeWriteBackUnavailable";

function createOrganizeMainButton(ui: OrganizeUIView): ReactNode {
  const { t, icon, label, state, errClass, errTitle, loading, canWrite, onRun } = ui;
  return createElement(
    "button",
    {
      type: "button",
      className: `dpi-btn dpi-main${errClass}`,
      "aria-label": t("organizeMainAria"),
      title: errTitle,
      "data-field": "dpi-organize-btn",
      "data-state": state,
      // 润色结果最终要写回输入框，写不回时整次调用就是纯浪费——一次真实的 LLM 请求 +
      // 一份真实账单，换来一句错误文案。失败在写回那一步才抛（writeDraft），所以这道门只能
      // 在发请求**之前**判断，否则钱已经花完了。
      disabled: loading || !canWrite,
      onClick: () => {
        void onRun();
      },
    },
    icon,
    label,
  );
}

interface OrganizeBadge {
  readonly icon: ReactNode;
  readonly label: string;
  readonly state: string;
}

/** 主键的三态外观：失败 > 在途 > 空闲（三者互斥，按同一优先级判）。 */
function organizeBadge(failed: string | undefined, loading: boolean, t: Translate): OrganizeBadge {
  if (failed !== undefined) {
    return { icon: createElement(FailIcon), label: t("organizeFailedShort"), state: "error" };
  }
  if (loading) {
    return { icon: createElement(SpinIcon), label: t("organizeLoading"), state: "loading" };
  }
  return { icon: createElement(TidyIcon), label: t("organizeIdle"), state: "idle" };
}

function createOrganizeButton(): (props: KitProps) => ReactNode {
  return function OrganizeButton(props: KitProps): ReactNode {
    const [loading, setLoading] = useState(false);
    const [failed, setFailed] = useState<string | undefined>(undefined);
    const [observation, setObservation] = useState<OrganizeObservation | undefined>(undefined);
    const seq = useRef(0);
    const inFlight = useRef(false);
    const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const draft: string =
      props.useInput === undefined
        ? ""
        : (props.useInput((state): string | undefined => state.draft) ?? "");
    const draftRev: number =
      props.useInput === undefined ? 0 : props.useInput((state) => state.draftRev);
    const phase: InputState["phase"] =
      props.useInput === undefined ? "plain" : props.useInput((state) => state.phase);
    const snap = props.useCard((state) => state);
    const writeBack = useWriteBack(
      { sessionId: props.sessionId ?? "", actions: props.inputActions, draftRev, phase },
      { unavailable: props.t(NO_WRITE_BACK_TITLE_KEY), stale: props.t("organizeWriteBackStale") },
    );

    useEffect(
      () => () => {
        seq.current += 1;
        if (flashTimer.current !== null) {
          clearTimeout(flashTimer.current);
        }
      },
      [],
    );

    async function handleOrganize(): Promise<void> {
      const ticket = writeBack.begin();
      try {
        await runOrganizeClick({
          t: props.t,
          loading,
          inFlight,
          seq,
          prompt: draft,
          sessionId: props.sessionId ?? "",
          timeoutMs: organizeFetchTimeoutMs(snap.organizeTimeoutMs),
          setLoading,
          setFailed,
          setObservation,
          flashTimer,
          writeDraft: (content: string): void => {
            writeBack.commit(content, ticket);
          },
        });
      } finally {
        writeBack.finish(ticket);
      }
    }

    const badge = organizeBadge(failed, loading, props.t);
    const replaceable = hasDraftFace(props.inputActions);
    // 提交期输入区只读，发起的润色无处可写：在发请求前就挡住，省一次真实 LLM 往返。
    // sessionId 缺席不是禁用理由：宿主侧 context/model 的 sessionId 都是可空位，
    // 无会话时照样能润色。
    const canWrite = replaceable && phase === "plain";
    let errTitle = props.t("organizeIdleTitle");
    if (failed !== undefined) {
      errTitle = props.t("organizeFailedTitle", { message: failed });
    } else if (!replaceable) {
      // 写不回时 title 直接说明原因（idle 档那句太泛，用户看不出该做什么）。
      errTitle = props.t(NO_WRITE_BACK_TITLE_KEY);
    } else if (phase !== "plain") {
      errTitle = props.t("organizeBusyTitle");
    }
    const ui: OrganizeUIView = {
      t: props.t,
      errTitle,
      icon: badge.icon,
      label: badge.label,
      state: badge.state,
      errClass: failed === undefined ? "" : " dpi-btn-err",
      loading,
      canWrite,
      onRun: handleOrganize,
    };
    const usage = observation === undefined ? undefined : createUsageReadout(observation, props.t);
    return createElement("span", { className: "dpi-wrap" }, createOrganizeMainButton(ui), usage);
  };
}

// ── 插件 apply ─────────────────────────────────────────────────────────────

export interface ClientCtx {
  effect: Context["effect"];
  /** 官方的反射接口：远端命名空间经 `get("remote:<namespace>", false)` 直接取出来，不建立 inject 依赖（缺席只少一栏数据）。 */
  get: Context["get"];
  slots: Pick<SlotRegistry, "inject" | "register">;
  configForms: {
    get: (entryId: string) => EntryForm;
  };
  locale: {
    register: (ns: typeof NS, dicts: LocaleCatalog) => () => void;
    bind: (ns: typeof NS) => Translate;
  };
}

/** 官方 register 类型化重载的字典参数在本包命名空间上的实例化（两语必须齐）。 */
export type LocaleCatalog = Record<BuiltInLocaleId, LocaleDictOf<typeof NS>>;

const inject = ["slots", "configForms", "locale"];

/** 注入输入框右侧的「润色」按钮（只此一枚控件）。
 *
 * store 经 inject 的 hooks.card 交给框架合成 useCard，组件只读 organizeTimeoutMs。 */
function injectDock(ctx: ClientCtx, store: OrganizeStore, t: Translate): void {
  const hooks = (): { hooks: { card: OrganizeStore } } => ({ hooks: { card: store } });
  ctx.slots.inject(SLOT_INPUT_RIGHT, () =>
    ctx.slots.register(
      {
        name: SLOT_INPUT_RIGHT,
        id: NS,
        order: 99,
        label: (): string => t("dockOrganizeEntry"),
        locale: NS,
        inject: hooks,
      },
      createOrganizeButton(),
    ),
  );
}

/** 注入输入框占位提示。
 *
 * chain 槽的 `select` 必须只依赖 owner：这里永远返回 `true` 表示本插件接管，
 * 文案在组件里用注册项 `inject` 给的 `t` 现取，切语言时宿主重渲染即可。
 * 占位内容不承载交互，只把「一键润色」在空输入框里点出来。 */
function injectInputPlaceholder(ctx: ClientCtx, t: Translate): void {
  ctx.slots.inject(SLOT_INPUT_PLACEHOLDER, () => {
    const unregister = ctx.slots.register(
      {
        name: SLOT_INPUT_PLACEHOLDER,
        select: () => true,
        inject: () => ({ t }),
      },
      (props: { readonly matched: boolean; readonly t: Translate }): string =>
        props.t("inputPlaceholder"),
    );
    return unregister;
  });
}

/** 插件详情页设置卡：模型/强度覆盖走同一份 ConfigForm 的原子 mutate。 */
function injectSettingsCard(
  ctx: ClientCtx,
  store: SettingsStore,
  scope: EntryForm,
  t: Translate,
  loadCatalog: () => Promise<ModelCatalogState>,
): void {
  const mutate = (
    ops: Parameters<EntryForm["mutate"]>[0],
    expectedRevision?: number,
  ): Promise<boolean> => scope.mutate(ops, expectedRevision);
  ctx.slots.inject(SLOT_BUNDLE_CONFIG, () => {
    const unregister = ctx.slots.register(
      {
        name: SLOT_BUNDLE_CONFIG,
        key: BUNDLE_PKG,
        inject: () => ({ t, hooks: { card: store }, mutate, loadCatalog }),
      },
      SettingsCard,
    );
    return unregister;
  });
}

function apply(ctx: ClientCtx): void {
  // 读取方法挂在模块级：卸载时必须随 effect 一起撤下，否则旧 ctx 与它的 remote 闭包
  // 一直留在内存里（重挂载后没人用得到，却仍被这个全局引用钉住）。
  // 身份比较防止「先卸旧、后装新」时旧 disposer 把新 reader 清掉。
  const reader = createInputPolishReader(ctx);
  inputPolishReader = reader;
  ctx.effect(
    () => () => {
      if (inputPolishReader === reader) {
        inputPolishReader = undefined;
      }
    },
    "dsh-input-polish: remote reader",
  );

  const scope = ctx.configForms.get(NS);
  const store = organizeStore(scope);
  const cardStore = settingsStore(scope);
  const loadCatalog = createModelCatalogLoader(ctx);

  ctx.effect(() => ctx.locale.register(NS, UI_MESSAGES), "dsh-input-polish: locale dictionaries");
  const t = ctx.locale.bind(NS);
  injectDock(ctx, store, t);
  injectInputPlaceholder(ctx, t);
  injectSettingsCard(ctx, cardStore, scope, t, loadCatalog);
}

export { inject, apply };
