// test/usage-record.test.ts —— M1 用量观测底座的纯函数/状态容器单测。
//
// 覆盖：TokenUsage 校验浅拷贝、cacheMetric 全分类与公式表、drainStreamResult 的
// 最后快照/晚到 usage/坏形状/抛流、UsageRing 50 条 FIFO、UsageMonitor 结算幂等/
// 并发/分组累计/reset/sink fail-open 与默认单行数值日志。
import { describe, it } from "vitest";
import { strict as assert } from "node:assert";
import type { FinishReason, StreamChunk, TokenUsage } from "@deepseek-ai/dsh-llm";
import {
  cacheMetric,
  createUsageRing,
  defaultUsageSink,
  drainStreamResult,
  finishFailureCode,
  POLISH_USAGE_LOG_PREFIX,
  promptTokensOf,
  sanitizeTokenUsage,
  USAGE_RING_LIMIT,
  USAGE_SCHEMA_VERSION,
  UsageMonitor,
  type PolishContextStats,
  type PolishStreamObservation,
  type PolishUsageRecord,
  type PolishUsageSettlement,
} from "../src/usage-record.ts";
import { logged } from "./setup-logs.ts";

function badChunk(value: unknown): StreamChunk {
  return value as StreamChunk;
}

function badUsage(value: unknown): TokenUsage {
  return value as TokenUsage;
}

async function* streamOf(chunks: readonly StreamChunk[]): AsyncGenerator<StreamChunk> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

async function* throwingStream(
  chunks: readonly StreamChunk[],
  failure: unknown,
): AsyncGenerator<StreamChunk> {
  for (const chunk of chunks) {
    yield chunk;
  }
  throw failure;
}

async function* nullChunkStream(): AsyncGenerator<StreamChunk> {
  yield badChunk(null);
}

const STOP = { type: "finish", reason: { kind: "stop" } } as const;
const TEXT_DELTA = "text-delta";
const REASONING_DELTA = "reasoning-delta";
const ERROR_FINISH: FinishReason = {
  kind: "error",
  failure: { code: "RATE_LIMIT", message: "provider 429" },
};

const USAGE_A: TokenUsage = {
  inputTokens: 800,
  outputTokens: 200,
  cacheReadTokens: 200,
  cacheWriteTokens: 0,
  totalTokens: 1200,
};
const USAGE_B: TokenUsage = {
  inputTokens: 100,
  outputTokens: 20,
  cacheReadTokens: 30,
  totalTokens: 150,
};

function streamObservation(
  overrides: Partial<PolishStreamObservation> = {},
): PolishStreamObservation {
  return {
    usage: undefined,
    invalidUsage: false,
    finishSeen: true,
    finishKind: "stop",
    anomalies: { usageAfterFinish: 0, duplicateFinish: 0 },
    ...overrides,
  };
}

function placeholderRecord(callId: number): PolishUsageRecord {
  return {
    schemaVersion: USAGE_SCHEMA_VERSION,
    callId,
    provider: "p",
    model: "m",
    startedAt: callId,
    durationMs: 0,
    outcome: "ok",
    finishSeen: true,
    finishKind: "stop",
    invalidUsage: false,
    cacheMetric: { status: "unavailable", reason: "no_usage" },
    anomalies: { usageAfterFinish: 0, duplicateFinish: 0 },
  };
}

function ignore(): undefined {
  /* 占位：本用例不需要 sink 输出 */
}

const silentSink = { write: ignore };

const FULL_CONTEXT_STATS: PolishContextStats = {
  includedMessages: 3,
  omittedMessages: 1,
  clippedMessages: 2,
  includedBytes: 1234,
  estimatedTokensHeuristic: 99,
  truncated: true,
  budgetReason: "budget",
  hardCapTriggered: false,
  anchorTrimmedMessages: 1,
  entriesSummaryBytes: 4321,
  entriesSummaryTruncated: true,
};

describe("sanitizeTokenUsage：安全浅拷贝与合法性", () => {
  it("保留显式 0 与缺省键，未知字段（含疑似敏感键）丢弃", () => {
    const result = sanitizeTokenUsage({
      inputTokens: 0,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      reasoningTokens: 0,
      extra: "dropped",
      sessionId: "s",
      draft: "草稿",
    });
    assert.equal(result.invalid, false);
    assert.deepEqual(result.usage, {
      inputTokens: 0,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      reasoningTokens: 0,
    });
    const copied = result.usage;
    assert.equal(Object.hasOwn(copied, "extra"), false);
    assert.equal(Object.hasOwn(copied, "sessionId"), false);

    const minimal = sanitizeTokenUsage({ inputTokens: 1, outputTokens: 2 });
    assert.deepEqual(minimal, { usage: { inputTokens: 1, outputTokens: 2 }, invalid: false });
    const minimalUsage = minimal.usage;
    assert.equal(Object.hasOwn(minimalUsage, "cacheReadTokens"), false);
    assert.equal(Object.hasOwn(minimalUsage, "totalTokens"), false);
    assert.equal(Object.hasOwn(minimalUsage, "reasoningTokens"), false);
  });

  it("坏整体形状（null/数组/原始值/缺必填）→ usage undefined + invalid", () => {
    for (const bad of [null, undefined, [], ["x"], "x", 3, true]) {
      assert.deepEqual(sanitizeTokenUsage(bad), { usage: undefined, invalid: true });
    }
    assert.deepEqual(sanitizeTokenUsage({}), { usage: undefined, invalid: true });
    assert.deepEqual(sanitizeTokenUsage({ inputTokens: 1 }), {
      usage: undefined,
      invalid: true,
    });
    assert.deepEqual(sanitizeTokenUsage({ outputTokens: 1 }), {
      usage: undefined,
      invalid: true,
    });
  });

  it("非法数值（负/小数/NaN/Infinity/超安全整数/字符串）不进入记录", () => {
    const badValues: readonly unknown[] = [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      "1",
      null,
      {},
    ];
    for (const bad of badValues) {
      const required = sanitizeTokenUsage({ inputTokens: bad, outputTokens: 1 });
      assert.deepEqual(required, { usage: undefined, invalid: true });
      const optional = sanitizeTokenUsage({
        inputTokens: 10,
        outputTokens: 20,
        cacheReadTokens: bad,
        cacheWriteTokens: 0,
      });
      assert.equal(optional.invalid, true);
      assert.deepEqual(optional.usage, { inputTokens: 10, outputTokens: 20, cacheWriteTokens: 0 });
    }
    const safeMax = sanitizeTokenUsage({
      inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: 0,
    });
    assert.equal(safeMax.invalid, false);
    assert.equal(safeMax.usage?.inputTokens, Number.MAX_SAFE_INTEGER);
    const negativeZero = sanitizeTokenUsage({ inputTokens: -0, outputTokens: 0 });
    assert.equal(Object.is(negativeZero.usage?.inputTokens, 0), true);
  });
});

describe("cacheMetric：严格口径与不可计算原因", () => {
  it("available：T-O 优先（含显式 W=0 / W 缺省 / R=0 / reasoning 不影响）", () => {
    assert.deepEqual(cacheMetric(USAGE_A), {
      status: "available",
      numerator: 200,
      denominator: 1000,
    });
    assert.equal(promptTokensOf(USAGE_A), 1000);
    const warmNoWrite: TokenUsage = {
      inputTokens: 800,
      outputTokens: 200,
      cacheReadTokens: 200,
      totalTokens: 1200,
    };
    assert.deepEqual(cacheMetric(warmNoWrite), {
      status: "available",
      numerator: 200,
      denominator: 1000,
    });
    const unreportedResidual: TokenUsage = {
      inputTokens: 700,
      outputTokens: 200,
      cacheReadTokens: 100,
      totalTokens: 1200,
    };
    assert.deepEqual(cacheMetric(unreportedResidual), {
      status: "available",
      numerator: 100,
      denominator: 1000,
    });
    const explicitZeroRead: TokenUsage = {
      inputTokens: 800,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 200,
      totalTokens: 1200,
      reasoningTokens: 50,
    };
    assert.deepEqual(cacheMetric(explicitZeroRead), {
      status: "available",
      numerator: 0,
      denominator: 1000,
    });
  });

  it("available：T 缺失时 U/R/W 全明确才取 U+R+W；W 显式 0 保留", () => {
    const deepseek: TokenUsage = {
      inputTokens: 700,
      outputTokens: 200,
      cacheReadTokens: 200,
      cacheWriteTokens: 200,
      totalTokens: 1300,
    };
    assert.deepEqual(cacheMetric(deepseek), {
      status: "available",
      numerator: 200,
      denominator: 1100,
    });
    const noTotalWriteZero: TokenUsage = {
      inputTokens: 800,
      outputTokens: 200,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
    };
    assert.deepEqual(cacheMetric(noTotalWriteZero), {
      status: "available",
      numerator: 200,
      denominator: 1000,
    });
    assert.equal(promptTokensOf(noTotalWriteZero), 1000);
  });

  it("no_usage / invalid_usage：缺 usage、标记非法、直接调用带坏数值均拒绝", () => {
    assert.deepEqual(cacheMetric(undefined), { status: "unavailable", reason: "no_usage" });
    assert.deepEqual(cacheMetric(undefined, true), {
      status: "unavailable",
      reason: "invalid_usage",
    });
    assert.deepEqual(cacheMetric(USAGE_A, true), {
      status: "unavailable",
      reason: "invalid_usage",
    });
    assert.deepEqual(cacheMetric(badUsage({ inputTokens: 1, outputTokens: Number.NaN })), {
      status: "unavailable",
      reason: "invalid_usage",
    });
    assert.deepEqual(cacheMetric(badUsage({ inputTokens: 1 })), {
      status: "unavailable",
      reason: "invalid_usage",
    });
    assert.equal(promptTokensOf(undefined), undefined);
    assert.equal(promptTokensOf(USAGE_A, true), undefined);
    assert.equal(
      promptTokensOf(badUsage({ inputTokens: 1, outputTokens: 2, totalTokens: 3.5 })),
      undefined,
    );
  });

  it("安全整数溢出：T 缺失时 U/R/W 之和超 MAX_SAFE_INTEGER 不产出精度丢失的 available", () => {
    const chunk = 6e15;
    assert.equal(Number.isSafeInteger(chunk), true);
    assert.equal(Number.isSafeInteger(chunk + chunk + chunk), false);
    const overflow: TokenUsage = {
      inputTokens: chunk,
      outputTokens: 1,
      cacheReadTokens: chunk,
      cacheWriteTokens: chunk,
    };
    assert.equal(promptTokensOf(overflow), undefined);
    assert.deepEqual(cacheMetric(overflow), {
      status: "unavailable",
      reason: "inconsistent_total",
    });

    // T 存在时分母本身精确安全，但已知桶和溢出同样不能按可用处理。
    const totalWithOverflowBuckets: TokenUsage = {
      inputTokens: chunk,
      outputTokens: 0,
      cacheReadTokens: chunk,
      cacheWriteTokens: chunk,
      totalTokens: Number.MAX_SAFE_INTEGER,
    };
    assert.equal(promptTokensOf(totalWithOverflowBuckets), Number.MAX_SAFE_INTEGER);
    assert.deepEqual(cacheMetric(totalWithOverflowBuckets), {
      status: "unavailable",
      reason: "inconsistent_total",
    });
  });

  it("missing_cache_read：R 缺失一律不可用（不推断 0）；T 存在仍可派生 P", () => {
    const noRead: TokenUsage = { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 };
    assert.deepEqual(cacheMetric(noRead), {
      status: "unavailable",
      reason: "missing_cache_read",
    });
    assert.equal(promptTokensOf(noRead), 1000);
    const noReadNoTotal: TokenUsage = { inputTokens: 1000, outputTokens: 200 };
    assert.deepEqual(cacheMetric(noReadNoTotal), {
      status: "unavailable",
      reason: "missing_cache_read",
    });
    assert.equal(promptTokensOf(noReadNoTotal), undefined);
    const noReadWrite: TokenUsage = {
      inputTokens: 1000,
      outputTokens: 200,
      cacheWriteTokens: 100,
    };
    assert.deepEqual(cacheMetric(noReadWrite), {
      status: "unavailable",
      reason: "missing_cache_read",
    });
  });

  it("denominator_unavailable / zero_prompt / inconsistent_total 的边界", () => {
    const noTotalNoWrite: TokenUsage = {
      inputTokens: 800,
      outputTokens: 200,
      cacheReadTokens: 200,
    };
    assert.deepEqual(cacheMetric(noTotalNoWrite), {
      status: "unavailable",
      reason: "denominator_unavailable",
    });
    assert.equal(promptTokensOf(noTotalNoWrite), undefined);
    const missingTotalWithReadNoWrite: TokenUsage = {
      inputTokens: 800,
      outputTokens: 200,
      cacheReadTokens: 0,
    };
    assert.deepEqual(cacheMetric(missingTotalWithReadNoWrite), {
      status: "unavailable",
      reason: "denominator_unavailable",
    });
    assert.equal(promptTokensOf(missingTotalWithReadNoWrite), undefined);

    const totalEqualsOutput: TokenUsage = {
      inputTokens: 0,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 200,
    };
    assert.deepEqual(cacheMetric(totalEqualsOutput), {
      status: "unavailable",
      reason: "zero_prompt",
    });
    assert.equal(promptTokensOf(totalEqualsOutput), undefined);
    const totalBelowOutput: TokenUsage = {
      inputTokens: 0,
      outputTokens: 200,
      cacheReadTokens: 0,
      totalTokens: 100,
    };
    assert.deepEqual(cacheMetric(totalBelowOutput), {
      status: "unavailable",
      reason: "zero_prompt",
    });
    const allZeroExplicit: TokenUsage = {
      inputTokens: 0,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    assert.deepEqual(cacheMetric(allZeroExplicit), {
      status: "unavailable",
      reason: "zero_prompt",
    });
    assert.equal(promptTokensOf(allZeroExplicit), undefined);

    const readOverTotal: TokenUsage = {
      inputTokens: 0,
      outputTokens: 200,
      cacheReadTokens: 1200,
      cacheWriteTokens: 0,
      totalTokens: 1200,
    };
    assert.deepEqual(cacheMetric(readOverTotal), {
      status: "unavailable",
      reason: "inconsistent_total",
    });
    assert.equal(promptTokensOf(readOverTotal), 1000);
    const bucketsExceed: TokenUsage = {
      inputTokens: 900,
      outputTokens: 200,
      cacheReadTokens: 200,
      totalTokens: 1200,
    };
    assert.deepEqual(cacheMetric(bucketsExceed), {
      status: "unavailable",
      reason: "inconsistent_total",
    });
    const explicitBucketsShort: TokenUsage = {
      inputTokens: 700,
      outputTokens: 200,
      cacheReadTokens: 200,
      cacheWriteTokens: 50,
      totalTokens: 1200,
    };
    assert.deepEqual(cacheMetric(explicitBucketsShort), {
      status: "unavailable",
      reason: "inconsistent_total",
    });
    const missingTotalWEmpty: TokenUsage = {
      inputTokens: 0,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    assert.deepEqual(cacheMetric(missingTotalWEmpty), {
      status: "unavailable",
      reason: "zero_prompt",
    });
  });
});

describe("drainStreamResult：最后快照与异常观测", () => {
  it("首个非空 reasoning/text delta 的耗时从排流开始计，只记第一次", async () => {
    let clock = 1000;
    async function* timed(): AsyncGenerator<StreamChunk> {
      yield { type: TEXT_DELTA, index: 0, text: "" };
      clock = 1010;
      yield { type: REASONING_DELTA, index: 0, text: "想" };
      clock = 1040;
      yield { type: TEXT_DELTA, index: 0, text: "答" };
      clock = 5000;
      yield { type: REASONING_DELTA, index: 0, text: "再想" };
      yield { type: TEXT_DELTA, index: 0, text: "再答" };
      yield STOP;
    }
    const result = await drainStreamResult(timed(), { now: () => clock });
    assert.equal(
      result.firstReasoningDeltaMs,
      10,
      "空 text-delta 不算首字，首个推理 delta 计 10ms",
    );
    assert.equal(result.firstTextDeltaMs, 40, "首个非空正文 delta 计 40ms，后续不覆盖");
    assert.equal(result.text, "答再答");
  });

  it("没有 delta 时不虚构首字耗时；时钟回退夹到 0", async () => {
    const emptyResult = await drainStreamResult(streamOf([]));
    assert.equal(emptyResult.firstTextDeltaMs, undefined);
    assert.equal(emptyResult.firstReasoningDeltaMs, undefined);

    let clock = 500;
    async function* backwards(): AsyncGenerator<StreamChunk> {
      clock = 400;
      yield { type: TEXT_DELTA, index: 0, text: "答" };
    }
    const result = await drainStreamResult(backwards(), { now: () => clock });
    assert.equal(result.firstTextDeltaMs, 0, "时钟回退按 0 夹住");
    assert.equal(result.firstReasoningDeltaMs, undefined);
  });

  it("usage 只在 finish 前以最后一条覆盖（不累加），显式 0 保留", async () => {
    const result = await drainStreamResult(
      streamOf([
        { type: "block-start", index: 0, blockType: "text" },
        badChunk({ type: TEXT_DELTA, index: 0 }),
        { type: TEXT_DELTA, index: 0, text: "你" },
        { type: "usage", usage: USAGE_A },
        { type: TEXT_DELTA, index: 0, text: "好" },
        { type: "usage", usage: USAGE_B },
        STOP,
      ]),
    );
    assert.equal(result.text, "你好");
    assert.equal(result.finishSeen, true);
    assert.equal(result.finishKind, "stop");
    assert.deepEqual(result.usage, USAGE_B);
    assert.equal(result.invalidUsage, false);
    assert.deepEqual(result.anomalies, { usageAfterFinish: 0, duplicateFinish: 0 });
    assert.deepEqual(result.stop, { kind: "completed" });

    const zeros = await drainStreamResult(
      streamOf([
        { type: "usage", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } },
        STOP,
      ]),
    );
    assert.deepEqual(zeros.usage, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
  });

  it("finish 后的 usage 忽略并记 anomaly；重复 finish 后者覆盖并记 anomaly", async () => {
    const late = await drainStreamResult(
      streamOf([{ type: "usage", usage: USAGE_A }, STOP, { type: "usage", usage: USAGE_B }]),
    );
    assert.deepEqual(late.usage, USAGE_A);
    assert.deepEqual(late.anomalies, { usageAfterFinish: 1, duplicateFinish: 0 });
    assert.equal(late.finishKind, "stop");

    const duplicated = await drainStreamResult(
      streamOf([STOP, { type: "finish", reason: { kind: "max-tokens" } }]),
    );
    assert.equal(duplicated.finishSeen, true);
    assert.equal(duplicated.finishKind, "max-tokens");
    assert.deepEqual(duplicated.anomalies, { usageAfterFinish: 0, duplicateFinish: 1 });

    const badThenValid = await drainStreamResult(
      streamOf([badChunk({ type: "finish" }), { type: "usage", usage: USAGE_A }, STOP]),
    );
    assert.equal(badThenValid.finishSeen, true);
    assert.equal(badThenValid.finishKind, "stop");
    assert.deepEqual(badThenValid.usage, undefined);
    assert.deepEqual(badThenValid.anomalies, { usageAfterFinish: 1, duplicateFinish: 1 });
  });

  it("坏 usage 不进入记录并标 invalidUsage；非法 finish 给安全 finishKind undefined", async () => {
    const badShape = await drainStreamResult(
      streamOf([badChunk({ type: "usage", usage: null }), STOP]),
    );
    assert.equal(badShape.usage, undefined);
    assert.equal(badShape.invalidUsage, true);

    const missingField = await drainStreamResult(streamOf([badChunk({ type: "usage" }), STOP]));
    assert.equal(missingField.usage, undefined);
    assert.equal(missingField.invalidUsage, true);

    const badThenGood = await drainStreamResult(
      streamOf([
        {
          type: "usage",
          usage: badUsage({ inputTokens: 1, outputTokens: 2, cacheReadTokens: -1 }),
        },
        { type: "usage", usage: USAGE_A },
        STOP,
      ]),
    );
    assert.deepEqual(badThenGood.usage, USAGE_A);
    assert.equal(badThenGood.invalidUsage, true);

    const emptyReason = await drainStreamResult(
      streamOf([badChunk({ type: "finish", reason: {} })]),
    );
    assert.equal(emptyReason.finishSeen, true);
    assert.equal(emptyReason.finishKind, undefined);
    assert.deepEqual(emptyReason.finish, {});

    const unsafeKind = await drainStreamResult(
      streamOf([badChunk({ type: "finish", reason: { kind: "bad kind secret" } })]),
    );
    assert.equal(unsafeKind.finishSeen, true);
    assert.equal(unsafeKind.finishKind, undefined);

    const nonRecordReason = await drainStreamResult(
      streamOf([badChunk({ type: "finish", reason: null })]),
    );
    assert.equal(nonRecordReason.finishSeen, true);
    assert.equal(nonRecordReason.finishKind, undefined);

    const missingReason = await drainStreamResult(streamOf([badChunk({ type: "finish" })]));
    assert.equal(missingReason.finishSeen, false);
    assert.equal(missingReason.finish, undefined);
    assert.equal(missingReason.finishKind, undefined);
  });

  it("空流与流迭代抛错：保留已见 usage，原错误装入 stop.threw", async () => {
    const empty = await drainStreamResult(streamOf([]));
    assert.equal(empty.text, "");
    assert.equal(empty.finishSeen, false);
    assert.equal(empty.finish, undefined);
    assert.equal(empty.finishKind, undefined);
    assert.equal(empty.usage, undefined);
    assert.equal(empty.invalidUsage, false);
    assert.deepEqual(empty.anomalies, { usageAfterFinish: 0, duplicateFinish: 0 });
    assert.deepEqual(empty.stop, { kind: "completed" });

    const boom = new Error("断流");
    const threw = await drainStreamResult(
      throwingStream(
        [
          { type: TEXT_DELTA, index: 0, text: "半" },
          { type: "usage", usage: USAGE_A },
        ],
        boom,
      ),
    );
    assert.equal(threw.text, "半");
    assert.equal(threw.usage?.cacheReadTokens, 200);
    assert.equal(threw.finishSeen, false);
    assert.ok(threw.stop.kind === "threw", "流迭代抛错应记入 stop.threw");
    assert.equal(threw.stop.error, boom);

    const badChunkStream = await drainStreamResult(nullChunkStream());
    assert.equal(badChunkStream.stop.kind, "threw");
  });
});

describe("finishFailureCode：仅取安全结构化 code", () => {
  it("合法 code 保留，缺失/非记录/非法字符/未识别 kind 一律 undefined", () => {
    assert.equal(finishFailureCode(ERROR_FINISH, "error"), "RATE_LIMIT");
    assert.equal(
      finishFailureCode({ kind: "error", failure: { code: "bad code with space" } }, "error"),
      undefined,
    );
    assert.equal(
      finishFailureCode({ kind: "error", failure: { code: "429" } }, "error"),
      undefined,
    );
    assert.equal(finishFailureCode({ kind: "error", failure: {} }, "error"), undefined);
    assert.equal(finishFailureCode({ kind: "error", failure: "bad" }, "error"), undefined);
    assert.equal(finishFailureCode({ kind: "error" }, "error"), undefined);
    assert.equal(finishFailureCode(ERROR_FINISH, undefined), undefined);
    assert.equal(finishFailureCode(undefined, "error"), undefined);
    assert.equal(finishFailureCode(null, "error"), undefined);
    assert.equal(finishFailureCode("error", "error"), undefined);
  });
});

describe("用量 ring：50 条 FIFO 有界副本", () => {
  it("超过 50 条淘汰最旧；snapshot 是副本；clear 清空", () => {
    assert.equal(USAGE_RING_LIMIT, 50);
    const ring = createUsageRing();
    assert.deepEqual(ring.snapshot(), []);
    for (let id = 1; id <= USAGE_RING_LIMIT + 1; id += 1) {
      ring.push(placeholderRecord(id));
    }
    const snapshot = ring.snapshot();
    assert.equal(snapshot.length, 50);
    assert.equal(snapshot.at(0)?.callId, 2);
    assert.equal(snapshot.at(-1)?.callId, 51);
    assert.notEqual(snapshot, ring.snapshot());
    Reflect.set(snapshot, 0, placeholderRecord(999));
    assert.equal(ring.snapshot().at(0)?.callId, 2);
    ring.clear();
    assert.deepEqual(ring.snapshot(), []);
  });
});

describe("用量 monitor：结算幂等、分组累计与 reset", () => {
  it("成功可用调用计入 covered 与 ΣR/ΣP；失败调用只进 actual/outcome", () => {
    let now = 1000;
    const written: PolishUsageRecord[] = [];
    const monitor = new UsageMonitor({
      now: () => now,
      sink: {
        write: (record) => {
          written.push(record);
        },
      },
    });
    const success = monitor.begin({
      provider: "deepseek",
      model: "m",
      reasoningEffort: "high",
      contextStats: FULL_CONTEXT_STATS,
    });
    assert.equal(success.record?.(), undefined, "settle 前没有可读记录");
    now = 1250;
    success.settle({
      outcome: "ok",
      stream: streamObservation({
        usage: USAGE_A,
        firstReasoningDeltaMs: 60,
        firstTextDeltaMs: 200,
      }),
    });
    const failure = monitor.begin({
      provider: "deepseek",
      model: "m",
      contextStats: { entriesSummaryBytes: 10, entriesSummaryTruncated: false },
    });
    now = 1200;
    failure.settle({
      outcome: "finish_error",
      failureCode: "RATE_LIMIT",
      stream: streamObservation({ usage: USAGE_B, finishKind: "error" }),
    });

    assert.equal(written.length, 2);
    const records = monitor.records();
    assert.equal(records.length, 2);
    const [okRecord, failedRecord] = records;
    assert.ok(okRecord);
    assert.equal(okRecord.schemaVersion, USAGE_SCHEMA_VERSION);
    assert.equal(okRecord.callId, 1);
    assert.equal(okRecord.provider, "deepseek");
    assert.equal(okRecord.model, "m");
    assert.equal(okRecord.reasoningEffort, "high");
    assert.equal(okRecord.startedAt, 1000);
    assert.equal(okRecord.durationMs, 250);
    assert.equal(okRecord.firstReasoningDeltaMs, 60);
    assert.equal(okRecord.firstTextDeltaMs, 200);
    assert.equal(success.record?.(), okRecord, "settle 后句柄交回本次记录，不串到别的调用");
    assert.equal(okRecord.outcome, "ok");
    assert.deepEqual(okRecord.usage, USAGE_A);
    assert.equal(okRecord.invalidUsage, false);
    assert.equal(okRecord.promptTokens, 1000);
    assert.deepEqual(okRecord.cacheMetric, {
      status: "available",
      numerator: 200,
      denominator: 1000,
    });
    assert.equal(okRecord.includedMessages, 3);
    assert.equal(okRecord.omittedMessages, 1);
    assert.equal(okRecord.clippedMessages, 2);
    assert.equal(okRecord.includedBytes, 1234);
    assert.equal(okRecord.estimatedTokensHeuristic, 99);
    assert.equal(okRecord.truncated, true);
    assert.equal(okRecord.budgetReason, "budget");
    assert.equal(okRecord.hardCapTriggered, false);
    assert.equal(okRecord.anchorTrimmedMessages, 1);
    assert.equal(okRecord.entriesSummaryBytes, 4321);
    assert.equal(okRecord.entriesSummaryTruncated, true);

    assert.ok(failedRecord);
    assert.equal(failedRecord.callId, 2);
    assert.equal(failedRecord.durationMs, 0, "时钟回退按 0 夹住");
    assert.equal(failedRecord.outcome, "finish_error");
    assert.equal(failedRecord.failureCode, "RATE_LIMIT");
    assert.equal(failedRecord.finishKind, "error");
    assert.equal("reasoningEffort" in failedRecord, false);
    assert.equal(failedRecord.promptTokens, 130, "失败调用仍保留原始派生提示 token 诊断");
    assert.equal(failedRecord.includedMessages, undefined);
    assert.equal(failedRecord.entriesSummaryBytes, 10);

    const route = monitor.routeStats("deepseek", "m");
    assert.ok(route);
    assert.equal(route.actualCalls, 2);
    assert.equal(route.successfulCalls, 1);
    assert.equal(route.coveredCalls, 1);
    assert.equal(route.cacheReadTokens, 200);
    assert.equal(route.promptTokens, 1000);
    assert.equal(route.outcomes.ok, 1);
    assert.equal(route.outcomes.finish_error, 1);
    assert.equal(route.unavailableReasons.no_usage, 0);
    assert.equal(monitor.routeStats("other", "m"), undefined);
  });

  it("成功但不可用按 reason 计数且不进 Σ；非法 usage/failureCode/finishKind 字段安全化", () => {
    const monitor = new UsageMonitor({ now: () => 5, sink: defaultUsageSink });
    const unavailable = monitor.begin({ provider: "p", model: "m" });
    unavailable.settle({
      outcome: "ok",
      stream: streamObservation({ invalidUsage: true, finishKind: undefined }),
    });
    const invalidFields = monitor.begin({ provider: "p", model: "m" });
    invalidFields.settle({
      outcome: "ok",
      failureCode: "bad code with space",
      stream: streamObservation({
        usage: badUsage({ inputTokens: 10, outputTokens: 20, cacheReadTokens: -1 }),
        finishKind: "bad kind!",
      }),
    });
    const missingRead = monitor.begin({ provider: "p", model: "m" });
    missingRead.settle({
      outcome: "ok",
      failureCode: "lower-valid",
      stream: streamObservation({
        usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
        finishKind: "stop",
      }),
    });

    const records = monitor.records();
    assert.equal(records.length, 3);
    const [first, second, third] = records;
    assert.ok(first !== undefined && second !== undefined && third !== undefined);
    assert.deepEqual(first.cacheMetric, { status: "unavailable", reason: "invalid_usage" });
    assert.equal(first.finishKind, undefined, "缺省 finishKind 不写键");
    assert.equal(second.invalidUsage, true);
    assert.equal(second.failureCode, undefined);
    assert.equal(second.finishKind, undefined);
    assert.equal(second.usage?.cacheReadTokens, undefined);
    assert.equal(second.promptTokens, undefined);
    assert.equal(third.failureCode, "lower-valid");
    assert.equal(third.finishKind, "stop");

    const route = monitor.routeStats("p", "m");
    assert.ok(route);
    assert.equal(route.actualCalls, 3);
    assert.equal(route.successfulCalls, 3);
    assert.equal(route.coveredCalls, 0);
    assert.equal(route.cacheReadTokens, 0);
    assert.equal(route.promptTokens, 0);
    assert.equal(route.unavailableReasons.invalid_usage, 2);
    assert.equal(route.unavailableReasons.missing_cache_read, 1);
    assert.equal(route.outcomes.ok, 3);
    assert.equal(route.outcomes.timeout, 0);
  });

  it("重复 settle 幂等；并发乱序结算不串；分组按 provider/model 独立", () => {
    const written: PolishUsageRecord[] = [];
    const monitor = new UsageMonitor({
      now: () => 1,
      sink: {
        write: (record) => {
          written.push(record);
        },
      },
    });
    const first = monitor.begin({ provider: "p", model: "a" });
    const second = monitor.begin({ provider: "p", model: "b" });
    const third = monitor.begin({ provider: "p2", model: "a" });
    second.settle({
      outcome: "ok",
      stream: streamObservation({
        usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, totalTokens: 115 },
      }),
    });
    first.settle({
      outcome: "timeout",
      failureCode: "timeout",
      stream: streamObservation({ usage: USAGE_A, finishKind: undefined, finishSeen: false }),
    });
    first.settle({ outcome: "ok", stream: streamObservation({ usage: USAGE_B }) });
    third.settle({
      outcome: "empty_result",
      failureCode: "empty_result",
      stream: streamObservation(),
    });

    assert.equal(written.length, 3, "重复 settle 不再写 sink");
    assert.deepEqual(
      monitor.records().map((record) => record.callId),
      [2, 1, 3],
      "ring 按结算顺序；重复结算未新增记录",
    );
    assert.equal(monitor.records().at(0)?.cacheMetric.status, "available");
    const snapshot = monitor.snapshot();
    assert.equal(snapshot.routes.length, 3);
    const routeA = snapshot.routes.find((route) => route.provider === "p" && route.model === "a");
    const routeB = snapshot.routes.find((route) => route.provider === "p" && route.model === "b");
    const routeP2 = snapshot.routes.find((route) => route.provider === "p2");
    assert.ok(routeA && routeB && routeP2);
    assert.equal(routeA.actualCalls, 1);
    assert.equal(routeA.outcomes.timeout, 1);
    assert.equal(routeB.coveredCalls, 1);
    assert.equal(routeB.cacheReadTokens, 5);
    assert.equal(routeB.promptTokens, 105);
    assert.equal(routeP2.outcomes.empty_result, 1);
    assert.equal(routeP2.coveredCalls, 0);
  });

  it("sink 抛错 fail-open，记录/计数仍落；snapshot/routeStats 返回副本", () => {
    const monitor = new UsageMonitor({
      now: () => 1,
      sink: {
        write: () => {
          throw new Error("sink 崩了");
        },
      },
    });
    const obs = monitor.begin({ provider: "p", model: "m" });
    assert.doesNotThrow(() => {
      obs.settle({ outcome: "ok", stream: streamObservation({ usage: USAGE_A }) });
    });
    assert.equal(monitor.records().length, 1);
    assert.equal(monitor.routeStats("p", "m")?.coveredCalls, 1);

    const fetched = monitor.routeStats("p", "m");
    assert.ok(fetched);
    Reflect.set(fetched.outcomes, "ok", 99);
    Reflect.set(fetched.unavailableReasons, "no_usage", 99);
    const snapshot = monitor.snapshot();
    const route = snapshot.routes.at(0);
    assert.ok(route);
    Reflect.set(route, "actualCalls", 99);
    Reflect.set(route.outcomes, "ok", 99);
    const records = monitor.records();
    Reflect.set(records, 0, placeholderRecord(999));
    assert.equal(monitor.snapshot().routes.at(0)?.actualCalls, 1);
    assert.equal(monitor.routeStats("p", "m")?.outcomes.ok, 1);
    assert.equal(monitor.routeStats("p", "m")?.unavailableReasons.no_usage, 0);
    assert.equal(monitor.records().at(0)?.callId, 1);
  });

  it("reset 清空 ring/计数并重置 callId；两个 monitor 互不共享", () => {
    const firstMonitor = new UsageMonitor({ now: () => 1, sink: silentSink });
    const secondMonitor = new UsageMonitor({ now: () => 1, sink: silentSink });
    firstMonitor
      .begin({ provider: "p", model: "m" })
      .settle({ outcome: "ok", stream: streamObservation() });
    firstMonitor
      .begin({ provider: "p", model: "m" })
      .settle({ outcome: "ok", stream: streamObservation() });
    assert.deepEqual(
      firstMonitor.records().map((record) => record.callId),
      [1, 2],
    );
    assert.deepEqual(secondMonitor.records(), []);
    assert.equal(secondMonitor.snapshot().routes.length, 0);
    firstMonitor.reset();
    assert.deepEqual(firstMonitor.records(), []);
    assert.equal(firstMonitor.snapshot().routes.length, 0);
    assert.equal(firstMonitor.routeStats("p", "m"), undefined);
    firstMonitor
      .begin({ provider: "p", model: "m" })
      .settle({ outcome: "ok", stream: streamObservation() });
    assert.equal(firstMonitor.records().at(0)?.callId, 1);
  });

  it("contextStats 只含部分字段：未提供的 entriesSummary 字段不写键", () => {
    const monitor = new UsageMonitor({ now: () => 1, sink: silentSink });
    monitor
      .begin({ provider: "p", model: "m", contextStats: { includedMessages: 4 } })
      .settle({ outcome: "ok", stream: streamObservation() });
    const [record] = monitor.records();
    assert.ok(record);
    assert.equal(record.includedMessages, 4);
    assert.equal(record.estimatedTokensHeuristic, undefined);
    assert.equal(Object.hasOwn(record, "entriesSummaryBytes"), false);
    assert.equal(Object.hasOwn(record, "entriesSummaryTruncated"), false);
    assert.equal(Object.hasOwn(record, "budgetReason"), false);
  });

  it("默认构造用真实时钟与默认 sink；日志单行带固定前缀、仅路由/数值/枚举", () => {
    const monitor = new UsageMonitor();
    const start = {
      provider: "deepseek",
      model: "chat",
      reasoningEffort: "high",
      contextStats: {
        ...FULL_CONTEXT_STATS,
        draft: "DRAFT_SECRET",
        sessionId: "SESSION_SECRET",
      },
      sessionId: "SESSION_SECRET",
      draft: "DRAFT_SECRET",
    };
    const obs = monitor.begin(start);
    obs.settle({
      outcome: "ok",
      stream: streamObservation({
        usage: USAGE_A,
        anomalies: { usageAfterFinish: 1, duplicateFinish: 2 },
      }),
    });
    const records = logged();
    assert.equal(records.length, 1);
    const [entry] = records;
    assert.ok(entry);
    assert.equal(entry.level, "info");
    assert.equal(entry.text.startsWith(POLISH_USAGE_LOG_PREFIX), true);
    const payload = entry.text.slice(POLISH_USAGE_LOG_PREFIX.length);
    assert.equal(payload.includes("\n"), false, "日志必须是单行");
    assert.equal(payload.includes("DRAFT_SECRET"), false, "不得带草稿/额外字段");
    assert.equal(payload.includes("SESSION_SECRET"), false, "不得带 sessionId");
    const parsed: unknown = JSON.parse(payload);
    const record = monitor.records().at(0);
    assert.ok(record);
    assert.deepEqual(parsed, structuredClone(record));
    const keys = Object.keys(parsed);
    for (const forbidden of [
      "sessionId",
      "draft",
      "prompt",
      "recentTurns",
      "entriesSummary",
      "content",
      "error",
      "message",
    ]) {
      assert.equal(keys.includes(forbidden), false, `日志不得含 ${forbidden}`);
    }
    assert.equal(record.anomalies.usageAfterFinish, 1);
    assert.equal(record.anomalies.duplicateFinish, 2);
    assert.equal(typeof record.startedAt, "number");
    assert.equal(record.durationMs >= 0, true);
  });
});

describe("结算契约：非法 failureCode 与异常结束的 admit", () => {
  it("settle 幂等忽略后到的不同结算；finishKind/failureCode 非安全串被丢弃", () => {
    const monitor = new UsageMonitor({ now: () => 2, sink: silentSink });
    const obs = monitor.begin({ provider: "p", model: "m" });
    const settlement: PolishUsageSettlement = {
      outcome: "finish_error",
      failureCode: "error",
      stream: streamObservation({ finishKind: "error" }),
    };
    obs.settle(settlement);
    obs.settle({ outcome: "ok", stream: streamObservation({ usage: USAGE_A }) });
    assert.equal(monitor.records().length, 1);
    assert.equal(monitor.records().at(0)?.outcome, "finish_error");
    assert.equal(monitor.records().at(0)?.failureCode, "error");
  });

  it("defaultUsageSink 可独立调用：null 之外字段（usage undefined）仍输出合法 JSON", () => {
    const record = placeholderRecord(7);
    defaultUsageSink.write(record);
    const [entry] = logged();
    assert.ok(entry);
    assert.equal(entry.text.startsWith(POLISH_USAGE_LOG_PREFIX), true);
    const parsed: unknown = JSON.parse(entry.text.slice(POLISH_USAGE_LOG_PREFIX.length));
    assert.ok(typeof parsed === "object" && parsed !== null);
    assert.equal(Reflect.get(parsed, "callId"), 7);
    assert.equal(Object.hasOwn(parsed, "usage"), false);
    assert.equal(Object.hasOwn(parsed, "finishKind"), true);
  });
});
