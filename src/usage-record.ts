// src/usage-record.ts —— 润色调用的用量观测底座：纯函数 + 进程内小型状态容器。
//
// 口径见 docs/DETAIL*.md 的用量观测说明：
//   · TokenUsage 只收安全非负整数；缺省（undefined）与显式 0 分开保留，非法值丢弃并标 invalidUsage。
//   · 缓存读数 = cacheReadTokens / promptTokens（优先 T-O，否则 U/R/W 全明确），任何不可计算都给出原因。
//   · 流里 finish 前的最后一条 usage 是累计快照，覆盖而非累加；finish 后的 usage 只记 anomaly。
//   · 仅 ok 且 available 的调用进 ΣR/ΣP/coveredCalls；失败调用只进 actual/outcome 分布。
//   · 日志只有路由/数值/枚举，绝不带草稿、历史、摘要、输出、错误正文、凭据或 sessionId。
import type { FinishReason, StreamChunk, TokenUsage } from "@deepseek-ai/dsh-llm";

/** 记录格式版本（未来字段演化时用于日志消费方判别）。 */
export const USAGE_SCHEMA_VERSION = 2;
/** 进程内有界 ring 容量：仅保留最后 50 条已结算记录。 */
export const USAGE_RING_LIMIT = 50;
/** 默认用量日志的固定前缀（单行 JSON 紧随其后）。 */
export const POLISH_USAGE_LOG_PREFIX = "[dsh-input-polish] polish-usage ";

/** 一次真实流调用的终态分类。 */
export type PolishOutcome =
  | "ok"
  | "empty_result"
  | "finish_error"
  | "timeout"
  | "caller_aborted"
  | "missing_finish"
  | "invalid_finish"
  | "stream_threw";

/** cacheMetric 不可计算的原因；口径见 cacheMetric()。 */
export type CacheUnavailableReason =
  | "no_usage"
  | "invalid_usage"
  | "missing_cache_read"
  | "denominator_unavailable"
  | "inconsistent_total"
  | "zero_prompt";

/** 最近对话预算的诊断原因（M1 仅透传旧全量行为；M2 预算算法复用同一枚举）。 */
export type BudgetReason = "disabled" | "empty" | "content-fit" | "budget" | "hard-cap";

/** 缓存读取占比的判别联合：available 只表示分子分母可计算，不是真实 KV 命中率。 */
export type CacheMetric =
  | { readonly status: "available"; readonly numerator: number; readonly denominator: number }
  | { readonly status: "unavailable"; readonly reason: CacheUnavailableReason };

/** TokenUsage 校验与安全浅拷贝的结果。 */
export interface TokenUsageCopy {
  /** 只包含合法已知字段；缺必填/必填非法时为 undefined。 */
  readonly usage: TokenUsage | undefined;
  /** 收到过非法字段或整体形状不合法（非对象/缺必填）。 */
  readonly invalid: boolean;
}

/** 流观测异常计数（均为诊断计数，不含任何正文）。 */
export interface StreamAnomalies {
  readonly usageAfterFinish: number;
  readonly duplicateFinish: number;
}

/** 流迭代停止方式：正常耗尽或抛出原值（保留非 Error 抛出）。 */
export type DrainStop =
  | { readonly kind: "completed" }
  | { readonly kind: "threw"; readonly error: unknown };

/** drainStreamResult 的交出：text 为原始拼接，trim/错误由调用方按原语义处理。 */
export interface DrainResult {
  readonly text: string;
  readonly finishSeen: boolean;
  readonly finish: FinishReason | undefined;
  /** 安全化的 finish.kind；缺失/畸形时为 undefined。 */
  readonly finishKind: string | undefined;
  readonly usage: TokenUsage | undefined;
  readonly invalidUsage: boolean;
  readonly anomalies: StreamAnomalies;
  /** 从开始排流到首个非空 text-delta 的毫秒数；没有正文 delta 时为 undefined。 */
  readonly firstTextDeltaMs?: number;
  /** 从开始排流到首个非空 reasoning-delta 的毫秒数；没有推理 delta 时为 undefined。 */
  readonly firstReasoningDeltaMs?: number;
  readonly stop: DrainStop;
}

/** drainStreamResult 的可选时刻源；测试注入确定性时钟，生产默认 Date.now。 */
export interface DrainStreamOptions {
  readonly now?: () => number;
}

/** 上下文/预算诊断字段（全部数值或枚举，无正文）。 */
export interface PolishContextStats {
  readonly includedMessages?: number;
  readonly omittedMessages?: number;
  readonly clippedMessages?: number;
  readonly includedBytes?: number;
  readonly estimatedTokensHeuristic?: number;
  readonly truncated?: boolean;
  readonly budgetReason?: BudgetReason;
  readonly hardCapTriggered?: boolean;
  readonly anchorTrimmedMessages?: number;
  readonly entriesSummaryBytes?: number;
  readonly entriesSummaryTruncated?: boolean;
}

/** 一条完整结算的润色用量记录（进程内观测/日志与 organize 回执摘要共用，只含数值与枚举）。 */
export interface PolishUsageRecord extends PolishContextStats {
  readonly schemaVersion: 2;
  readonly callId: number;
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly firstTextDeltaMs?: number;
  readonly firstReasoningDeltaMs?: number;
  readonly outcome: PolishOutcome;
  readonly finishSeen: boolean;
  readonly finishKind?: string;
  readonly failureCode?: string;
  readonly usage?: TokenUsage;
  readonly invalidUsage: boolean;
  readonly promptTokens?: number;
  readonly cacheMetric: CacheMetric;
  readonly anomalies: StreamAnomalies;
}

/** 开始一次调用的路由与上下文元数据（provider/model/effort 由 runOrganize 填，stats 由调用层填）。 */
export interface PolishUsageStart {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly contextStats?: PolishContextStats;
}

/** 流观测的安全字段子集：不携带模型输出正文，避免被写入记录/日志。 */
export interface PolishStreamObservation {
  readonly usage: TokenUsage | undefined;
  readonly invalidUsage: boolean;
  readonly finishSeen: boolean;
  readonly finishKind: string | undefined;
  readonly anomalies: StreamAnomalies;
  readonly firstTextDeltaMs?: number;
  readonly firstReasoningDeltaMs?: number;
}

/** 一次调用的终态结算参数。 */
export interface PolishUsageSettlement {
  readonly outcome: PolishOutcome;
  readonly failureCode?: string;
  readonly stream: PolishStreamObservation;
}

/** 单次调用观察句柄：settle 幂等（重复调用忽略）。 */
export interface PolishUsageObservation {
  readonly settle: (settlement: PolishUsageSettlement) => void;
  /** 已结算的记录（UsageMonitor 提供）；自定义观察者可省略，UI 观测摘要据此生成。 */
  readonly record?: () => PolishUsageRecord | undefined;
}

/** runOrganize 的可选观察者入口；默认不传即无副作用。 */
export interface PolishUsageObserver {
  readonly begin: (start: PolishUsageStart) => PolishUsageObservation;
}

/** 逐条 sink：生产默认写单行日志，测试可注入捕获或抛错替身。 */
export interface UsageSink {
  readonly write: (record: PolishUsageRecord) => void;
}

/** 某个 provider/model 路由的累计计数。 */
export interface RouteUsageCounters {
  readonly actualCalls: number;
  readonly successfulCalls: number;
  readonly coveredCalls: number;
  readonly cacheReadTokens: number;
  readonly promptTokens: number;
  readonly outcomes: Readonly<Record<PolishOutcome, number>>;
  readonly unavailableReasons: Readonly<Record<CacheUnavailableReason, number>>;
}

/** snapshot() 中按 provider/model 分组的一项。 */
export interface RouteUsageEntry extends RouteUsageCounters {
  readonly provider: string;
  readonly model: string;
}

/** 进程内观测快照（ring 副本 + 累计路由计数副本）。 */
export interface UsageMonitorSnapshot {
  readonly records: readonly PolishUsageRecord[];
  readonly routes: readonly RouteUsageEntry[];
}

export interface UsageMonitorOptions {
  readonly sink?: UsageSink;
  readonly now?: () => number;
}

const SAFE_FINISH_KIND = /^[A-Za-z][\w-]{0,63}$/u;
const SAFE_FAILURE_CODE = /^[A-Za-z][\w.:-]{0,63}$/u;
const USAGE_FIELDS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;
type UsageField = (typeof USAGE_FIELDS)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readUsageFields(raw: Record<string, unknown>): {
  readonly values: Partial<Record<UsageField, number>>;
  readonly invalid: boolean;
} {
  const values: Partial<Record<UsageField, number>> = {};
  let invalid = false;
  for (const field of USAGE_FIELDS) {
    const value = raw[field];
    if (value !== undefined) {
      if (isSafeCount(value)) {
        values[field] = value === 0 ? 0 : value;
      } else {
        invalid = true;
      }
    }
  }
  return { values, invalid };
}

/**
 * 校验并浅拷贝原始 usage：未知字段丢弃；缺省保持缺省；显式 0 保留；
 * 任何非法值（负数/小数/NaN/Infinity/超安全整数/字符串/null/数组）不入记录并标 invalid。
 */
export function sanitizeTokenUsage(raw: unknown): TokenUsageCopy {
  if (!isRecord(raw)) {
    return { usage: undefined, invalid: true };
  }
  const { values, invalid } = readUsageFields(raw);
  const { inputTokens, outputTokens } = values;
  if (inputTokens === undefined || outputTokens === undefined) {
    return { usage: undefined, invalid: true };
  }
  return {
    invalid,
    usage: {
      inputTokens,
      outputTokens,
      ...(values.totalTokens === undefined ? {} : { totalTokens: values.totalTokens }),
      ...(values.cacheReadTokens === undefined ? {} : { cacheReadTokens: values.cacheReadTokens }),
      ...(values.cacheWriteTokens === undefined
        ? {}
        : { cacheWriteTokens: values.cacheWriteTokens }),
      ...(values.reasoningTokens === undefined ? {} : { reasoningTokens: values.reasoningTokens }),
    },
  };
}

type ExactPromptResult =
  | { readonly kind: "ok"; readonly prompt: number }
  | { readonly kind: "zero" }
  | { readonly kind: "overflow" };

/** 精确 prompt token 分母：只有 T-O（T 存在）或 U+R+W（T 缺省且 R/W 均明确）两种来源。
 *  U/R/W 各自是安全整数但和可能超过 MAX_SAFE_INTEGER：溢出必须报 overflow，不能交出精度丢失的分母。 */
function exactPromptResult(usage: TokenUsage): ExactPromptResult {
  const { totalTokens } = usage;
  if (totalTokens === undefined) {
    const { cacheReadTokens, cacheWriteTokens } = usage;
    if (cacheReadTokens === undefined || cacheWriteTokens === undefined) {
      return { kind: "zero" };
    }
    const sum = usage.inputTokens + cacheReadTokens + cacheWriteTokens;
    if (!Number.isSafeInteger(sum)) {
      return { kind: "overflow" };
    }
    return sum > 0 ? { kind: "ok", prompt: sum } : { kind: "zero" };
  }
  const prompt = totalTokens - usage.outputTokens;
  return prompt > 0 ? { kind: "ok", prompt } : { kind: "zero" };
}

function exactPromptTokens(usage: TokenUsage): number | undefined {
  const result = exactPromptResult(usage);
  return result.kind === "ok" ? result.prompt : undefined;
}

function unavailableCache(reason: CacheUnavailableReason): CacheMetric {
  return { status: "unavailable", reason };
}

/**
 * 严格判定缓存读取占比 R/P：
 *   P 优先取 T-O，否则在 T 缺失时要求 U/R/W 全明确取 U+R+W；P<=0 → zero_prompt；
 *   三分量和溢出安全整数（或已知桶和溢出）→ inconsistent_total，绝不返回精度丢失的 available。
 *   R 缺失一律 missing_cache_read（不推断 0）；T 缺失且 W 缺失 → denominator_unavailable。
 *   已知桶和 K=U+R+(W??0) 必须 <=P；R、W 都明确时还必须 K===P，否则 inconsistent_total。
 *   W 缺席但 T 可用时 K<P 的余量视为未显式上报桶，不拒绝。
 */
export function cacheMetric(usage: TokenUsage | undefined, invalidUsage = false): CacheMetric {
  if (usage === undefined) {
    return unavailableCache(invalidUsage ? "invalid_usage" : "no_usage");
  }
  const clean = sanitizeTokenUsage(usage);
  if (invalidUsage || clean.invalid || clean.usage === undefined) {
    return unavailableCache("invalid_usage");
  }
  const value = clean.usage;
  const read = value.cacheReadTokens;
  if (read === undefined) {
    return unavailableCache("missing_cache_read");
  }
  const write = value.cacheWriteTokens;
  if (value.totalTokens === undefined && write === undefined) {
    return unavailableCache("denominator_unavailable");
  }
  const exact = exactPromptResult(value);
  if (exact.kind === "overflow") {
    return unavailableCache("inconsistent_total");
  }
  if (exact.kind === "zero") {
    return unavailableCache("zero_prompt");
  }
  const { prompt } = exact;
  const known = value.inputTokens + read + (write ?? 0);
  if (!Number.isSafeInteger(known) || known > prompt) {
    return unavailableCache("inconsistent_total");
  }
  if (write !== undefined && known !== prompt) {
    return unavailableCache("inconsistent_total");
  }
  return { status: "available", numerator: read, denominator: prompt };
}

/** 诊断用 prompt token 分母；仅两种精确来源且 P>0 时给出。 */
export function promptTokensOf(
  usage: TokenUsage | undefined,
  invalidUsage = false,
): number | undefined {
  let result: number | undefined;
  if (usage === undefined || invalidUsage) {
    result = undefined;
  } else {
    const { usage: cleanUsage, invalid } = sanitizeTokenUsage(usage);
    result = invalid || cleanUsage === undefined ? undefined : exactPromptTokens(cleanUsage);
  }
  return result;
}

function safeFinishKindText(value: string | undefined): string | undefined {
  return value !== undefined && SAFE_FINISH_KIND.test(value) ? value : undefined;
}

function finishKindOf(finish: unknown): string | undefined {
  let result: string | undefined;
  if (isRecord(finish)) {
    const { kind } = finish;
    result = typeof kind === "string" ? safeFinishKindText(kind) : undefined;
  }
  return result;
}

/** 提取结构化 failure.code（仅安全标识符）；错误正文/堆栈永不进入记录。 */
export function finishFailureCode(
  finish: unknown,
  finishKind: string | undefined,
): string | undefined {
  let result: string | undefined;
  if (finish !== undefined && finishKind !== undefined && isRecord(finish)) {
    const { failure } = finish;
    if (isRecord(failure)) {
      const { code } = failure;
      result = typeof code === "string" && SAFE_FAILURE_CODE.test(code) ? code : undefined;
    }
  }
  return result;
}

interface DrainState {
  text: string;
  finish: FinishReason | undefined;
  finishChunks: number;
  usage: TokenUsage | undefined;
  invalidUsage: boolean;
  usageAfterFinish: number;
  duplicateFinish: number;
  firstTextDeltaMs: number | undefined;
  firstReasoningDeltaMs: number | undefined;
}

function acceptUsageChunk(state: DrainState, rawUsage: unknown): void {
  if (state.finishChunks > 0) {
    state.usageAfterFinish += 1;
  } else {
    const { usage, invalid } = sanitizeTokenUsage(rawUsage);
    state.usage = usage;
    // 保守粘滞：finish 前任一 usage 快照非法即永久标 invalidUsage；后续合法快照只替换 usage
    // 供诊断，cacheMetric 仍按 invalid_usage 拒绝，避免坏读数被后续快照洗白。
    state.invalidUsage ||= invalid;
  }
}

function acceptFinishChunk(state: DrainState, reason: FinishReason): void {
  if (state.finishChunks > 0) {
    state.duplicateFinish += 1;
  }
  state.finishChunks += 1;
  state.finish = reason;
}

function withFirstDeltaMs(
  mark: number | undefined,
  text: string,
  elapsed: () => number,
): number | undefined {
  return mark === undefined && text.length > 0 ? elapsed() : mark;
}

/**
 * 聚合流：text-delta 拼接文本；finish 前最后一条 usage 覆盖为新快照（绝不累加）；
 * finish 后到达的 usage 忽略并记 anomaly；重复 finish 保留旧"后者覆盖"语义并记 anomaly；
 * 流迭代抛出的原值装进 stop，由 drainStreamToText 原样重抛。
 */
export async function drainStreamResult(
  stream: AsyncIterable<StreamChunk>,
  options: DrainStreamOptions = {},
): Promise<DrainResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const elapsed = (): number => Math.max(0, now() - startedAt);
  const state: DrainState = {
    text: "",
    finish: undefined,
    finishChunks: 0,
    usage: undefined,
    invalidUsage: false,
    usageAfterFinish: 0,
    duplicateFinish: 0,
    firstTextDeltaMs: undefined,
    firstReasoningDeltaMs: undefined,
  };
  let stop: DrainStop = { kind: "completed" };
  try {
    for await (const chunk of stream) {
      if (chunk.type === "text-delta" && typeof chunk.text === "string") {
        state.firstTextDeltaMs = withFirstDeltaMs(state.firstTextDeltaMs, chunk.text, elapsed);
        state.text += chunk.text;
      } else if (chunk.type === "reasoning-delta" && typeof chunk.text === "string") {
        state.firstReasoningDeltaMs = withFirstDeltaMs(
          state.firstReasoningDeltaMs,
          chunk.text,
          elapsed,
        );
      } else if (chunk.type === "usage") {
        acceptUsageChunk(state, chunk.usage);
      } else if (chunk.type === "finish") {
        acceptFinishChunk(state, chunk.reason);
      }
    }
  } catch (error: unknown) {
    // gates-allow: 流迭代异常转为 stop 状态由 drainStreamToText 原样重抛，非静默吞异常
    stop = { kind: "threw", error };
  }
  return {
    text: state.text,
    finishSeen: state.finish !== undefined,
    finish: state.finish,
    finishKind: state.finish === undefined ? undefined : finishKindOf(state.finish),
    usage: state.usage,
    invalidUsage: state.invalidUsage,
    anomalies: {
      usageAfterFinish: state.usageAfterFinish,
      duplicateFinish: state.duplicateFinish,
    },
    ...(state.firstTextDeltaMs === undefined ? {} : { firstTextDeltaMs: state.firstTextDeltaMs }),
    ...(state.firstReasoningDeltaMs === undefined
      ? {}
      : { firstReasoningDeltaMs: state.firstReasoningDeltaMs }),
    stop,
  };
}

/** 最后 50 条已结算记录的有界 FIFO 接口。 */
export interface UsageRing {
  readonly push: (record: PolishUsageRecord) => void;
  readonly snapshot: () => readonly PolishUsageRecord[];
  readonly clear: () => void;
}

export function createUsageRing(): UsageRing {
  const items: PolishUsageRecord[] = [];
  return {
    push: (record: PolishUsageRecord): void => {
      items.push(record);
      if (items.length > USAGE_RING_LIMIT) {
        items.shift();
      }
    },
    snapshot: (): readonly PolishUsageRecord[] => [...items],
    clear: (): void => {
      items.length = 0;
    },
  };
}

function routeKey(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

function emptyOutcomes(): Record<PolishOutcome, number> {
  return {
    ok: 0,
    empty_result: 0,
    finish_error: 0,
    timeout: 0,
    caller_aborted: 0,
    missing_finish: 0,
    invalid_finish: 0,
    stream_threw: 0,
  };
}

function emptyUnavailableReasons(): Record<CacheUnavailableReason, number> {
  return {
    no_usage: 0,
    invalid_usage: 0,
    missing_cache_read: 0,
    denominator_unavailable: 0,
    inconsistent_total: 0,
    zero_prompt: 0,
  };
}

interface MutableCounters {
  actualCalls: number;
  successfulCalls: number;
  coveredCalls: number;
  cacheReadTokens: number;
  promptTokens: number;
  outcomes: Record<PolishOutcome, number>;
  unavailableReasons: Record<CacheUnavailableReason, number>;
}

interface RouteEntry {
  readonly provider: string;
  readonly model: string;
  readonly counters: MutableCounters;
}

function emptyCounters(): MutableCounters {
  return {
    actualCalls: 0,
    successfulCalls: 0,
    coveredCalls: 0,
    cacheReadTokens: 0,
    promptTokens: 0,
    outcomes: emptyOutcomes(),
    unavailableReasons: emptyUnavailableReasons(),
  };
}

function copyCounters(counters: MutableCounters): RouteUsageCounters {
  return {
    actualCalls: counters.actualCalls,
    successfulCalls: counters.successfulCalls,
    coveredCalls: counters.coveredCalls,
    cacheReadTokens: counters.cacheReadTokens,
    promptTokens: counters.promptTokens,
    outcomes: { ...counters.outcomes },
    unavailableReasons: { ...counters.unavailableReasons },
  };
}

function contextOf(stats: PolishContextStats | undefined): PolishContextStats {
  if (stats === undefined) {
    return {};
  }
  return {
    ...(stats.includedMessages === undefined ? {} : { includedMessages: stats.includedMessages }),
    ...(stats.omittedMessages === undefined ? {} : { omittedMessages: stats.omittedMessages }),
    ...(stats.clippedMessages === undefined ? {} : { clippedMessages: stats.clippedMessages }),
    ...(stats.includedBytes === undefined ? {} : { includedBytes: stats.includedBytes }),
    ...(stats.estimatedTokensHeuristic === undefined
      ? {}
      : { estimatedTokensHeuristic: stats.estimatedTokensHeuristic }),
    ...(stats.truncated === undefined ? {} : { truncated: stats.truncated }),
    ...(stats.budgetReason === undefined ? {} : { budgetReason: stats.budgetReason }),
    ...(stats.hardCapTriggered === undefined ? {} : { hardCapTriggered: stats.hardCapTriggered }),
    ...(stats.anchorTrimmedMessages === undefined
      ? {}
      : { anchorTrimmedMessages: stats.anchorTrimmedMessages }),
    ...(stats.entriesSummaryBytes === undefined
      ? {}
      : { entriesSummaryBytes: stats.entriesSummaryBytes }),
    ...(stats.entriesSummaryTruncated === undefined
      ? {}
      : { entriesSummaryTruncated: stats.entriesSummaryTruncated }),
  };
}

/** 生产默认 sink：每次结算一条固定前缀的单行数值 JSON 日志。 */
export const defaultUsageSink: UsageSink = {
  write(record: PolishUsageRecord): void {
    console.info(`[dsh-input-polish] polish-usage ${JSON.stringify(record)}`);
  },
};

/**
 * 进程内用量观测器（每个插件 apply 各持一份，经闭包注入 scope；不留模块级全局）。
 * ring 保留最后 50 条；按 provider/model 累计计数；sink 写入失败 fail-open。
 */
export class UsageMonitor implements PolishUsageObserver {
  private readonly ring = createUsageRing();
  private readonly routes = new Map<string, RouteEntry>();
  private readonly sink: UsageSink;
  private readonly now: () => number;
  private nextCallId = 1;

  public constructor(options: UsageMonitorOptions = {}) {
    this.sink = options.sink ?? defaultUsageSink;
    this.now = options.now ?? Date.now;
  }

  public begin(start: PolishUsageStart): PolishUsageObservation {
    const callId = this.nextCallId;
    this.nextCallId += 1;
    const startedAt = this.now();
    let settled = false;
    let record: PolishUsageRecord | undefined;
    return {
      settle: (settlement: PolishUsageSettlement): void => {
        if (settled) {
          return;
        }
        settled = true;
        record = this.recordSettlement(callId, startedAt, start, settlement);
      },
      record: (): PolishUsageRecord | undefined => record,
    };
  }

  public records(): readonly PolishUsageRecord[] {
    return this.ring.snapshot();
  }

  public routeStats(provider: string, model: string): RouteUsageCounters | undefined {
    const entry = this.routes.get(routeKey(provider, model));
    return entry === undefined ? undefined : copyCounters(entry.counters);
  }

  public snapshot(): UsageMonitorSnapshot {
    const routes: RouteUsageEntry[] = [];
    for (const entry of this.routes.values()) {
      routes.push({
        provider: entry.provider,
        model: entry.model,
        ...copyCounters(entry.counters),
      });
    }
    return { records: this.ring.snapshot(), routes };
  }

  public reset(): void {
    this.ring.clear();
    this.routes.clear();
    this.nextCallId = 1;
  }

  private recordSettlement(
    callId: number,
    startedAt: number,
    start: PolishUsageStart,
    settlement: PolishUsageSettlement,
  ): PolishUsageRecord {
    const record = this.buildRecord(callId, startedAt, start, settlement);
    this.ring.push(record);
    this.aggregate(record);
    try {
      this.sink.write(record);
    } catch {
      // gates-allow: sink 写入失败必须 fail-open，不改变润色结果或结算
      /* sink fail-open：观测写入失败不得改变润色结果或其它结算 */
    }
    return record;
  }

  private buildRecord(
    callId: number,
    startedAt: number,
    start: PolishUsageStart,
    settlement: PolishUsageSettlement,
  ): PolishUsageRecord {
    const { stream } = settlement;
    let usage: TokenUsage | undefined;
    let { invalidUsage } = stream;
    if (stream.usage !== undefined) {
      const { usage: copiedUsage, invalid } = sanitizeTokenUsage(stream.usage);
      usage = copiedUsage;
      invalidUsage ||= invalid;
    }
    const metric = cacheMetric(usage, invalidUsage);
    const promptTokens = promptTokensOf(usage, invalidUsage);
    const finishKind = safeFinishKindText(stream.finishKind);
    const failureCode =
      settlement.failureCode !== undefined && SAFE_FAILURE_CODE.test(settlement.failureCode)
        ? settlement.failureCode
        : undefined;
    return {
      schemaVersion: USAGE_SCHEMA_VERSION,
      callId,
      provider: start.provider,
      model: start.model,
      ...(start.reasoningEffort === undefined ? {} : { reasoningEffort: start.reasoningEffort }),
      startedAt,
      durationMs: Math.max(0, this.now() - startedAt),
      ...(stream.firstTextDeltaMs === undefined
        ? {}
        : { firstTextDeltaMs: stream.firstTextDeltaMs }),
      ...(stream.firstReasoningDeltaMs === undefined
        ? {}
        : { firstReasoningDeltaMs: stream.firstReasoningDeltaMs }),
      outcome: settlement.outcome,
      finishSeen: stream.finishSeen,
      ...(finishKind === undefined ? {} : { finishKind }),
      ...(failureCode === undefined ? {} : { failureCode }),
      ...(usage === undefined ? {} : { usage }),
      invalidUsage,
      ...(promptTokens === undefined ? {} : { promptTokens }),
      cacheMetric: metric,
      anomalies: {
        usageAfterFinish: stream.anomalies.usageAfterFinish,
        duplicateFinish: stream.anomalies.duplicateFinish,
      },
      ...contextOf(start.contextStats),
    };
  }

  private aggregate(record: PolishUsageRecord): void {
    const key = routeKey(record.provider, record.model);
    let entry = this.routes.get(key);
    if (entry === undefined) {
      entry = { provider: record.provider, model: record.model, counters: emptyCounters() };
      this.routes.set(key, entry);
    }
    const { counters } = entry;
    counters.actualCalls += 1;
    counters.outcomes[record.outcome] += 1;
    if (record.outcome !== "ok") {
      return;
    }
    counters.successfulCalls += 1;
    if (record.cacheMetric.status === "available") {
      counters.coveredCalls += 1;
      counters.cacheReadTokens += record.cacheMetric.numerator;
      counters.promptTokens += record.cacheMetric.denominator;
      return;
    }
    counters.unavailableReasons[record.cacheMetric.reason] += 1;
  }
}
