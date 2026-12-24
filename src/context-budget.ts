// src/context-budget.ts —— host/client 共用的纯函数：最近对话预算与目录摘要 64 KiB 上限。
//
// 设计约束（见 docs/DETAIL*.md 与 CHANGELOG.md 的润色链路缓存就绪说明）：
//   · 全部按 UTF-8 字节判定（不读 tokenizer/设置/时钟/会话），按 Unicode 码点切，不拆代理对/多字节序列。
//   · 单条规范化记录 = `role: text`，超 C 时保留头/尾约一半字节并在中间放固定裁剪标注，总长 ≤ C。
//   · 窗口由旧→新逐条模拟无状态滞回：越过高水位才从最旧端弹出非保护记录，降到低水位为目标；
//     若被受保护锚点挡住且仍超 H 或条数超 Hm，则进入锚点跨度硬上限回退（保证输出 ≤ H）。
//   · 目录摘要上限保头部整行、固定尾注计入上限；未超限与已封顶文本逐字节不变（幂等）。
// 标注文案由调用方词典注入，不含动态数量/时间，避免 prompt 跨轮漂移。

/** 默认 M 档预算：H=32 KiB / Hm=8 / C=8 KiB；低水位由算法派生 L=16 KiB / Lm=4。 */
export const DEFAULT_RECENT_TURNS_BUDGET: RecentTurnsBudget = {
  maxMessages: 8,
  maxBytes: 32_768,
  maxTurnBytes: 8192,
};

/** 目录摘要上限：固定 64 KiB（UTF-8 字节）。 */
export const CONTEXT_SUMMARY_MAX_BYTES = 65_536;

/** 目录摘要超限时附加的固定尾注（无动态省略数/时间）。 */
export const CONTEXT_SUMMARY_TRUNCATION_NOTE = "[目录摘要已达上限，后续条目已省略]";

export type RecentTurnRole = "user" | "assistant";

/** 最近对话预算配置（0 表示关闭该块）。 */
export interface RecentTurnsBudget {
  readonly maxMessages: number;
  readonly maxBytes: number;
  readonly maxTurnBytes: number;
}

/** 一条待规范化/裁剪的真实最近轮记录（role + 原文，不含草稿）。 */
export interface RecentTurnRecord {
  readonly role: RecentTurnRole;
  readonly text: string;
}

/** 固定标注（来自注入的 HostMessages 字典，不插值）。 */
export interface RecentTurnsMarkers {
  readonly omitted: string;
  readonly truncated: string;
}

export type RecentTurnsBudgetReason = "disabled" | "empty" | "content-fit" | "budget" | "hard-cap";

/** 最近对话预算诊断统计（只进 stats/日志，不进 prompt）。 */
export interface RecentTurnsStats {
  readonly includedMessages: number;
  readonly omittedMessages: number;
  readonly clippedMessages: number;
  readonly includedBytes: number;
  readonly estimatedTokensHeuristic: number;
  readonly truncated: boolean;
  readonly reason: RecentTurnsBudgetReason;
  readonly hardCapTriggered: boolean;
  readonly anchorTrimmedMessages: number;
}

export interface BudgetedRecentTurns {
  readonly text: string;
  readonly stats: RecentTurnsStats;
}

/** 目录摘要封顶结果：text 为最终文本（≤上限），bytes 为最终 UTF-8 字节数。 */
export interface FittedContextSummary {
  readonly text: string;
  readonly bytes: number;
  readonly truncated: boolean;
}

const ROLE_PREFIX: Readonly<Record<RecentTurnRole, string>> = {
  user: "user: ",
  assistant: "assistant: ",
};

const UTF8_ENCODER = new TextEncoder();

interface Utf8Char {
  readonly length: number;
  readonly bytes: number;
}

function utf8CharAt(text: string, index: number): Utf8Char {
  const point = Number(text.codePointAt(index));
  if (point > 65_535) {
    return { length: 2, bytes: 4 };
  }
  if (point < 128) {
    return { length: 1, bytes: 1 };
  }
  if (point < 2048) {
    return { length: 1, bytes: 2 };
  }
  // 其余 BMP 码点与孤立代理项（TextEncoder 按 U+FFFD）均占 3 字节。
  return { length: 1, bytes: 3 };
}

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const char = utf8CharAt(text, end);
    if (bytes + char.bytes > maxBytes) {
      break;
    }
    bytes += char.bytes;
    end += char.length;
  }
  return text.slice(0, end);
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  let bytes = 0;
  let start = text.length;
  while (start > 0) {
    let charStart = start - 1;
    const pair = Number(text.codePointAt(start - 2));
    if (pair > 65_535) {
      charStart = start - 2;
    }
    const char = charStart === start - 2 ? { length: 2, bytes: 4 } : utf8CharAt(text, charStart);
    if (bytes + char.bytes > maxBytes) {
      break;
    }
    bytes += char.bytes;
    start = charStart;
  }
  return text.slice(start);
}

interface ClippedRecordLine {
  readonly line: string;
  readonly clipped: boolean;
}

function clipRecordLine(
  record: RecentTurnRecord,
  maxTurnBytes: number,
  truncatedMarker: string,
): ClippedRecordLine {
  const prefix = ROLE_PREFIX[record.role];
  const text = record.text.trim();
  const full = `${prefix}${text}`;
  if (utf8ByteLength(full) <= maxTurnBytes) {
    return { line: full, clipped: false };
  }
  const markerBytes = utf8ByteLength(truncatedMarker);
  const available = maxTurnBytes - utf8ByteLength(prefix) - markerBytes;
  if (available < 0) {
    // 仅未校验配置会走到：保证任意 C 下单条输出仍不超过 C。
    return { line: sliceUtf8Head(full, Math.max(0, maxTurnBytes)), clipped: true };
  }
  const headBudget = Math.floor(available / 2);
  const tailBudget = available - headBudget;
  let head = sliceUtf8Head(text, headBudget);
  let tail = sliceUtf8Tail(text, tailBudget);
  const headNewline = head.lastIndexOf("\n");
  if (headNewline !== -1) {
    head = head.slice(0, headNewline);
  }
  const tailNewline = tail.indexOf("\n");
  if (tailNewline !== -1) {
    tail = tail.slice(tailNewline + 1);
  }
  return { line: `${prefix}${head}${truncatedMarker}${tail}`, clipped: true };
}

interface NormalizedTurn {
  readonly role: RecentTurnRole;
  readonly line: string;
  readonly bytes: number;
}

function normalizeTurns(
  records: readonly RecentTurnRecord[],
  maxTurnBytes: number,
  truncatedMarker: string,
): { readonly turns: NormalizedTurn[]; readonly clippedMessages: number } {
  const turns: NormalizedTurn[] = [];
  let clippedMessages = 0;
  for (const record of records) {
    if (record.text.trim() !== "") {
      const { line, clipped } = clipRecordLine(record, maxTurnBytes, truncatedMarker);
      turns.push({ role: record.role, line, bytes: utf8ByteLength(line) });
      if (clipped) {
        clippedMessages += 1;
      }
    }
  }
  return { turns, clippedMessages };
}

function renderedByteCount(
  turns: readonly NormalizedTurn[],
  omitted: boolean,
  omittedMarkerBytes: number,
): number {
  let bytes = omitted ? omittedMarkerBytes + 1 : 0;
  for (const turn of turns) {
    bytes += turn.bytes;
  }
  return bytes + turns.length - 1;
}

interface WatermarkLimits {
  readonly highMessages: number;
  readonly highBytes: number;
  readonly lowMessages: number;
  readonly lowBytes: number;
  readonly omittedMarkerBytes: number;
}

interface HardCapOutcome {
  readonly window: NormalizedTurn[];
  readonly anchorTrimmedMessages: number;
}

interface ReconcileContext {
  readonly limits: WatermarkLimits;
  readonly seen: number;
  readonly item: NormalizedTurn;
  readonly lastAssistant: NormalizedTurn | undefined;
}

function exceedsHigh(
  turns: readonly NormalizedTurn[],
  limits: WatermarkLimits,
  seen: number,
): boolean {
  return (
    turns.length > limits.highMessages ||
    renderedByteCount(turns, turns.length < seen, limits.omittedMarkerBytes) > limits.highBytes
  );
}

function belowLow(
  turns: readonly NormalizedTurn[],
  limits: WatermarkLimits,
  seen: number,
): boolean {
  return (
    turns.length <= limits.lowMessages &&
    renderedByteCount(turns, turns.length < seen, limits.omittedMarkerBytes) <= limits.lowBytes
  );
}

function anchorsOf(
  lastUser: NormalizedTurn | undefined,
  lastAssistant: NormalizedTurn | undefined,
): Set<NormalizedTurn> {
  const anchors = new Set<NormalizedTurn>();
  if (lastUser !== undefined) {
    anchors.add(lastUser);
  }
  if (lastAssistant !== undefined) {
    anchors.add(lastAssistant);
  }
  return anchors;
}

function frontPopWindow(
  turns: readonly NormalizedTurn[],
  anchors: ReadonlySet<NormalizedTurn>,
  limits: WatermarkLimits,
  seen: number,
): NormalizedTurn[] {
  let removed = 0;
  for (const [offset, oldest] of turns.entries()) {
    if (anchors.has(oldest)) {
      break;
    }
    const candidate = turns.slice(offset);
    if (belowLow(candidate, limits, seen)) {
      removed = offset;
      break;
    }
    removed = offset + 1;
  }
  return turns.slice(removed);
}

function hardCapWindow(
  turns: readonly NormalizedTurn[],
  anchors: ReadonlySet<NormalizedTurn>,
  context: ReconcileContext,
): HardCapOutcome {
  const { item, lastAssistant, limits, seen } = context;
  const keptAnchors = turns.filter((turn) => anchors.has(turn));
  const anchorTrimmedMessages = turns.length - keptAnchors.length;
  let current = keptAnchors;
  if (exceedsHigh(current, limits, seen)) {
    const keepLevel2 = new Set<NormalizedTurn>([item]);
    if (lastAssistant !== undefined) {
      keepLevel2.add(lastAssistant);
    }
    current = current.filter((turn) => keepLevel2.has(turn));
    if (exceedsHigh(current, limits, seen)) {
      current = [item];
      if (exceedsHigh(current, limits, seen)) {
        current = [];
      }
    }
  }
  return { window: current, anchorTrimmedMessages };
}

function renderTurns(
  turns: readonly NormalizedTurn[],
  omitted: boolean,
  omittedMarker: string,
): string {
  if (turns.length === 0) {
    return "";
  }
  const body = turns.map((turn) => turn.line).join("\n");
  return omitted ? `${omittedMarker}\n${body}` : body;
}

function emptyStats(reason: "disabled" | "empty", clippedMessages = 0): RecentTurnsStats {
  return {
    includedMessages: 0,
    omittedMessages: 0,
    clippedMessages,
    includedBytes: 0,
    estimatedTokensHeuristic: 0,
    truncated: false,
    reason,
    hardCapTriggered: false,
    anchorTrimmedMessages: 0,
  };
}

/** 单条规范化记录至少容纳 role 前缀 + 固定裁剪标注的字节数。 */
export function minimumRecentTurnBytes(markers: RecentTurnsMarkers): number {
  const roleBytes = Math.max(
    utf8ByteLength(ROLE_PREFIX.user),
    utf8ByteLength(ROLE_PREFIX.assistant),
  );
  return roleBytes + utf8ByteLength(markers.truncated);
}

/** 两条满额规范化锚点 + 固定省略标注 + 两处换行所需的最小总字节。 */
export function minimumRecentTurnsBlockBytes(
  maxTurnBytes: number,
  markers: RecentTurnsMarkers,
): number {
  return maxTurnBytes * 2 + utf8ByteLength(markers.omitted) + 2;
}

/**
 * 最近对话预算（纯函数、确定性）：规范化单条记录→逐条滞回→锚点保护→锚点跨度硬上限回退。
 * 任意输入下输出 block 的 UTF-8 字节 ≤ maxBytes（0 关闭返回空串）。
 */
export function budgetRecentTurns(
  records: readonly RecentTurnRecord[],
  budget: RecentTurnsBudget,
  markers: RecentTurnsMarkers,
): BudgetedRecentTurns {
  if (budget.maxMessages <= 0 || budget.maxBytes <= 0 || budget.maxTurnBytes <= 0) {
    return { text: "", stats: emptyStats("disabled") };
  }
  const { turns, clippedMessages } = normalizeTurns(
    records,
    budget.maxTurnBytes,
    markers.truncated,
  );
  if (turns.length === 0) {
    return { text: "", stats: emptyStats("empty", clippedMessages) };
  }
  const highMessages = budget.maxMessages;
  const highBytes = budget.maxBytes;
  const lowMessages = Math.max(2, Math.floor(highMessages / 2));
  const lowBytes = Math.floor(highBytes / 2);
  const omittedMarkerBytes = utf8ByteLength(markers.omitted);
  const limits: WatermarkLimits = {
    highMessages,
    highBytes,
    lowMessages,
    lowBytes,
    omittedMarkerBytes,
  };

  let window: NormalizedTurn[] = [];
  let lastUser: NormalizedTurn | undefined;
  let lastAssistant: NormalizedTurn | undefined;
  let seen = 0;
  let hardCapTriggered = false;
  let anchorTrimmedMessages = 0;
  for (const [index, item] of turns.entries()) {
    seen += 1;
    if (item.role === "user") {
      lastUser = item;
    } else {
      lastAssistant = item;
    }
    window.push(item);
    const anchors = anchorsOf(lastUser, lastAssistant);
    if (exceedsHigh(window, limits, seen)) {
      window = frontPopWindow(window, anchors, limits, seen);
    }
    if (index === turns.length - 1 && exceedsHigh(window, limits, seen)) {
      hardCapTriggered = true;
      const capped = hardCapWindow(window, anchors, {
        limits,
        seen,
        item,
        lastAssistant,
      });
      const { window: cappedWindow, anchorTrimmedMessages: cappedTrimmed } = capped;
      window = cappedWindow;
      anchorTrimmedMessages += cappedTrimmed;
    }
  }

  const includedMessages = window.length;
  const omittedMessages = turns.length - includedMessages;
  const omitted = omittedMessages > 0;
  const text = renderTurns(window, omitted, markers.omitted);
  let reason: RecentTurnsBudgetReason = "content-fit";
  if (hardCapTriggered) {
    reason = "hard-cap";
  } else if (omitted || clippedMessages > 0) {
    reason = "budget";
  }
  return {
    text,
    stats: {
      includedMessages,
      omittedMessages,
      clippedMessages,
      includedBytes: utf8ByteLength(text),
      estimatedTokensHeuristic: Math.ceil(text.length / 4),
      truncated: omitted || clippedMessages > 0,
      reason,
      hardCapTriggered,
      anchorTrimmedMessages,
    },
  };
}

/**
 * 目录摘要行级上限：未超限逐字节不变；超限保头部整行，下一整行会超限即停并追加固定尾注
 * （尾注计入上限）；若第一行本身超限则 UTF-8 安全取前缀。输出必 ≤ maxBytes，故幂等。
 */
export function fitContextSummary(
  lines: readonly string[],
  maxBytes: number = CONTEXT_SUMMARY_MAX_BYTES,
): FittedContextSummary {
  const original = lines.join("\n");
  const originalBytes = utf8ByteLength(original);
  if (originalBytes <= maxBytes) {
    return { text: original, bytes: originalBytes, truncated: false };
  }
  if (maxBytes <= 0) {
    return { text: "", bytes: 0, truncated: true };
  }
  const noteBytes = utf8ByteLength(CONTEXT_SUMMARY_TRUNCATION_NOTE);
  if (noteBytes + 1 > maxBytes) {
    const clippedNote = sliceUtf8Head(CONTEXT_SUMMARY_TRUNCATION_NOTE, maxBytes);
    return { text: clippedNote, bytes: utf8ByteLength(clippedNote), truncated: true };
  }
  const headBudget = maxBytes - noteBytes - 1;
  const kept: string[] = [];
  let keptBytes = 0;
  for (const line of lines) {
    const lineBytes = utf8ByteLength(line);
    const separator = kept.length === 0 ? 0 : 1;
    if (keptBytes + separator + lineBytes <= headBudget) {
      kept.push(line);
      keptBytes += separator + lineBytes;
    } else {
      if (kept.length === 0) {
        kept.push(sliceUtf8Head(line, headBudget));
      }
      break;
    }
  }
  const text = `${kept.join("\n")}\n${CONTEXT_SUMMARY_TRUNCATION_NOTE}`;
  return { text, bytes: utf8ByteLength(text), truncated: true };
}

/** 字符串入口（host 防御裁剪用）：按换行拆回行数组后走同一 helper，行内换行语义保持。 */
export function limitContextSummary(
  summary: string,
  maxBytes: number = CONTEXT_SUMMARY_MAX_BYTES,
): FittedContextSummary {
  return fitContextSummary(summary.split("\n"), maxBytes);
}
