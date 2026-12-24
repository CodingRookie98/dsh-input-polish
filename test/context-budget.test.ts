// test/context-budget.test.ts —— 最近对话预算与目录摘要 64 KiB 上限的纯函数矩阵。
//
// 覆盖 D3=M（32 KiB/8 条/8 KiB，低水位 16 KiB/4 条，滞回、锚点保护、锚点跨度硬上限回退）
// 与 D4=A（64 KiB 行级封顶、保头部整行、固定尾注、UTF-8 安全、幂等）。
import { describe, it } from "vitest";
import { strict as assert } from "node:assert";
import {
  budgetRecentTurns,
  CONTEXT_SUMMARY_MAX_BYTES,
  CONTEXT_SUMMARY_TRUNCATION_NOTE,
  DEFAULT_RECENT_TURNS_BUDGET,
  fitContextSummary,
  limitContextSummary,
  minimumRecentTurnBytes,
  minimumRecentTurnsBlockBytes,
  utf8ByteLength,
  type RecentTurnRecord,
  type RecentTurnsBudget,
  type RecentTurnsMarkers,
} from "../src/context-budget.ts";
import { HOST_MESSAGES } from "../src/host-messages.ts";

const { zh } = HOST_MESSAGES;
const zhMarkers: RecentTurnsMarkers = {
  omitted: zh.sysRecentTurnsOmitted,
  truncated: zh.sysRecentTurnTruncated,
};
const DEFAULT_BUDGET = DEFAULT_RECENT_TURNS_BUDGET;
const L_DEFAULT = Math.floor(DEFAULT_BUDGET.maxBytes / 2);
const H_DEFAULT = DEFAULT_BUDGET.maxBytes;
const MARKER = zhMarkers.truncated;
const OMITTED_MARKER = zhMarkers.omitted;

function turn(role: "user" | "assistant", text: string): RecentTurnRecord {
  return { role, text };
}

function shortConversation(count: number): RecentTurnRecord[] {
  return Array.from({ length: count }, (_item, index) =>
    turn(index % 2 === 0 ? "user" : "assistant", `消息${String(index)}`),
  );
}

function normalizedLine(record: RecentTurnRecord): string {
  return `${record.role}: ${record.text.trim()}`;
}

function nearFullLine(record: RecentTurnRecord, maxBytes: number): RecentTurnRecord {
  const prefixBytes = utf8ByteLength(`${record.role}: `);
  return turn(record.role, "x".repeat(maxBytes - prefixBytes));
}

function wellFormed(text: string): boolean {
  return new TextDecoder().decode(new TextEncoder().encode(text)) === text;
}

function expectBoundedBudget(
  text: string,
  stats: {
    readonly includedMessages: number;
    readonly includedBytes: number;
    readonly estimatedTokensHeuristic: number;
  },
  budget: RecentTurnsBudget,
): void {
  assert.ok(
    utf8ByteLength(text) <= budget.maxBytes,
    `字节 ${utf8ByteLength(text)} > ${budget.maxBytes}`,
  );
  assert.equal(stats.includedBytes, utf8ByteLength(text));
  assert.equal(stats.estimatedTokensHeuristic, Math.ceil(text.length / 4));
  assert.ok(
    stats.includedMessages <= Math.max(1, budget.maxMessages),
    `条数 ${stats.includedMessages} > ${budget.maxMessages}`,
  );
}

describe("utf-8 字节与最小值", () => {
  it("按码点正确计数 ASCII/二字节/三字节/四字节/孤立代理项", () => {
    assert.equal(utf8ByteLength(""), 0);
    assert.equal(utf8ByteLength("abc"), 3);
    assert.equal(utf8ByteLength("é"), 2);
    assert.equal(utf8ByteLength("汉"), 3);
    assert.equal(utf8ByteLength("😀"), 4);
    assert.equal(utf8ByteLength("\uD800"), 3, "孤立代理项按 TextEncoder 的 U+FFFD 计 3 字节");
    assert.equal(utf8ByteLength("a汉😀é"), 1 + 3 + 4 + 2);
  });

  it("最小值由实际 role 前缀与标注字节推导（无魔法数）", () => {
    const markerBytes = utf8ByteLength(zhMarkers.truncated);
    assert.equal(minimumRecentTurnBytes(zhMarkers), utf8ByteLength("assistant: ") + markerBytes);
    assert.equal(
      minimumRecentTurnsBlockBytes(123, zhMarkers),
      246 + utf8ByteLength(zhMarkers.omitted) + 2,
    );
    assert.equal(CONTEXT_SUMMARY_MAX_BYTES, 65_536);
  });
});

describe("budgetRecentTurns：关闭/空/原样", () => {
  it("任一配置为 0 即禁用：空串 + disabled 统计（不裁剪、不省略）", () => {
    const records = [turn("user", "你好")];
    for (const budget of [
      { maxMessages: 0, maxBytes: 100, maxTurnBytes: 100 },
      { maxMessages: 8, maxBytes: 0, maxTurnBytes: 100 },
      { maxMessages: 8, maxBytes: 100, maxTurnBytes: 0 },
    ]) {
      const result = budgetRecentTurns(records, budget, zhMarkers);
      assert.equal(result.text, "");
      assert.deepEqual(result.stats, {
        includedMessages: 0,
        omittedMessages: 0,
        clippedMessages: 0,
        includedBytes: 0,
        estimatedTokensHeuristic: 0,
        truncated: false,
        reason: "disabled",
        hardCapTriggered: false,
        anchorTrimmedMessages: 0,
      });
    }
  });

  it("无记录或全是空白文本 → 空串 + empty 统计", () => {
    const empty = budgetRecentTurns([], DEFAULT_BUDGET, zhMarkers);
    assert.equal(empty.text, "");
    assert.equal(empty.stats.reason, "empty");
    assert.equal(empty.stats.includedMessages, 0);
    assert.equal(empty.stats.omittedMessages, 0);
    const blank = budgetRecentTurns(
      [turn("user", "   \n "), turn("assistant", "\t")],
      DEFAULT_BUDGET,
      zhMarkers,
    );
    assert.equal(blank.text, "");
    assert.equal(blank.stats.reason, "empty");
    assert.equal(blank.stats.clippedMessages, 0);
  });

  it("未超限：文本与旧 role: text 格式逐字一致，content-fit、无标注", () => {
    const records = [turn("user", " 你好 "), turn("assistant", "世界\n第二行")];
    const result = budgetRecentTurns(records, DEFAULT_BUDGET, zhMarkers);
    const expected = "user: 你好\nassistant: 世界\n第二行";
    assert.equal(result.text, expected);
    assert.deepEqual(result.stats, {
      includedMessages: 2,
      omittedMessages: 0,
      clippedMessages: 0,
      includedBytes: utf8ByteLength(expected),
      estimatedTokensHeuristic: Math.ceil(expected.length / 4),
      truncated: false,
      reason: "content-fit",
      hardCapTriggered: false,
      anchorTrimmedMessages: 0,
    });
    assert.equal(result.text.includes(OMITTED_MARKER), false);
    assert.equal(result.text.includes(MARKER), false);
  });
});

describe("单条规范化裁剪：≤C、UTF-8 安全、居中标注", () => {
  it("超长 CJK/emoji/换行文本保留头尾并包含固定标注，≤ C", () => {
    const budget: RecentTurnsBudget = { maxMessages: 8, maxBytes: 4000, maxTurnBytes: 200 };
    const text = `开头一行\n${"汉字😀".repeat(80)}\n结尾一行😀`;
    const result = budgetRecentTurns([turn("assistant", text)], budget, zhMarkers);
    const bytes = utf8ByteLength(result.text);
    assert.ok(bytes <= budget.maxTurnBytes, `单条 ${bytes} > ${budget.maxTurnBytes}`);
    assert.equal(result.text.startsWith("assistant: "), true);
    assert.equal(result.text.includes(MARKER), true);
    assert.equal(result.text.split(MARKER).length - 1, 1, "标注只出现一次");
    assert.equal(wellFormed(result.text), true, "不得拆代理对/多字节序列");
    assert.equal(result.stats.clippedMessages, 1);
    assert.equal(result.stats.includedMessages, 1);
    assert.equal(result.stats.omittedMessages, 0);
    assert.equal(result.stats.truncated, true);
    assert.equal(result.stats.reason, "budget");
    assert.equal(result.stats.hardCapTriggered, false);
    assert.equal(result.text.endsWith("结尾一行😀"), true, "尾部保留原文结尾");
    assert.equal(result.text.slice(0, result.text.indexOf(MARKER)).includes("开头一行"), true);
  });

  it("长无换行单行（ASCII/emoji）也安全裁剪到 ≤C，且保留尾字符", () => {
    for (const role of ["user", "assistant"] as const) {
      const budget: RecentTurnsBudget = { maxMessages: 8, maxBytes: 1000, maxTurnBytes: 64 };
      const longText = `é${"😀".repeat(40)}é`;
      const result = budgetRecentTurns([turn(role, longText)], budget, zhMarkers);
      assert.equal(result.text.startsWith(`${role}: `), true);
      assert.equal(utf8ByteLength(result.text) <= 64, true);
      assert.equal(result.text.includes("\n"), false);
      assert.equal(result.text.includes(MARKER), true);
      assert.equal(wellFormed(result.text), true);
      assert.equal(result.text.endsWith("é"), true);
    }
  });

  it("文本内换行处优先回退，避免把标注插在半个词/序列中间", () => {
    const budget: RecentTurnsBudget = { maxMessages: 8, maxBytes: 1000, maxTurnBytes: 100 };
    const text = `AAAA\nBBBB\n${"C".repeat(100)}\nDDDD\nEEEE`;
    const result = budgetRecentTurns([turn("user", text)], budget, zhMarkers);
    const markerIndex = result.text.indexOf(MARKER);
    assert.ok(markerIndex > 0);
    const head = result.text.slice("user: ".length, markerIndex);
    assert.equal(head.includes("AAAA"), true);
    assert.equal(head.endsWith("\n"), false, "头部在换行前回退，不带悬空半行");
    const tail = result.text.slice(markerIndex + MARKER.length);
    assert.equal(tail.startsWith("D"), true);
    assert.equal(utf8ByteLength(result.text) <= 100, true);
  });

  it("c 小到连 role+标注都放不下时仍保证输出 ≤ C", () => {
    const budget: RecentTurnsBudget = { maxMessages: 8, maxBytes: 100, maxTurnBytes: 5 };
    const result = budgetRecentTurns([turn("user", "hello")], budget, zhMarkers);
    assert.equal(result.text, "user:");
    assert.equal(utf8ByteLength(result.text), 5);
    assert.equal(result.stats.clippedMessages, 1);
    assert.equal(result.stats.reason, "budget");
  });
});

describe("高低水位滞回与默认 M 档", () => {
  it("默认档常量：H=32768/Hm=8/C=8192，低水位 L=16384/Lm=4 派生", () => {
    assert.deepEqual(DEFAULT_BUDGET, { maxMessages: 8, maxBytes: 32_768, maxTurnBytes: 8192 });
    assert.equal(L_DEFAULT, 16_384);
  });

  it("30 条短消息：默认 M 下总字节 ≤H 且条数 ≤8，旧消息被省略并带固定首标", () => {
    const records = shortConversation(30);
    const result = budgetRecentTurns(records, DEFAULT_BUDGET, zhMarkers);
    expectBoundedBudget(result.text, result.stats, DEFAULT_BUDGET);
    assert.equal(result.stats.includedMessages <= 8, true);
    assert.equal(result.stats.reason, "budget");
    assert.equal(result.stats.truncated, true);
    assert.equal(result.stats.hardCapTriggered, false);
    assert.equal(result.stats.anchorTrimmedMessages, 0);
    assert.equal(result.stats.omittedMessages, 30 - result.stats.includedMessages);
    assert.ok(result.stats.omittedMessages > 0);
    assert.equal(result.text.startsWith(`${OMITTED_MARKER}\n`), true);
    assert.equal(result.text.includes("消息29"), true, "最新记录保留");
    assert.equal(result.text.includes("消息0"), false, "最旧记录被省略");
  });

  it("越线后从最旧端降到低水位（4 条）；随后追加保持头部字节稳定", () => {
    const nine = shortConversation(9);
    const first = budgetRecentTurns(nine, DEFAULT_BUDGET, zhMarkers);
    assert.equal(first.stats.includedMessages, 4, "越线后目标低水位 Lm=4");
    assert.equal(first.stats.omittedMessages, 5);
    assert.equal(first.stats.truncated, true);
    assert.equal(first.text.includes("消息4"), false);
    assert.equal(first.text.includes("消息5"), true);
    assert.equal(first.text.includes("消息8"), true);

    const ten = [...nine, turn("assistant", "追加的新消息")];
    const second = budgetRecentTurns(ten, DEFAULT_BUDGET, zhMarkers);
    assert.equal(second.stats.includedMessages, 5, "未再越线前只追加，不立刻再裁");
    assert.equal(second.text.startsWith(first.text), true, "滞回后旧头部字节保持不变");
    assert.equal(second.text.endsWith("assistant: 追加的新消息"), true);
  });

  it("仅 user / 仅 assistant 历史也各自保护最新锚点且不超限", () => {
    const users = Array.from({ length: 11 }, (_item, index) => turn("user", `U${String(index)}`));
    const userResult = budgetRecentTurns(users, DEFAULT_BUDGET, zhMarkers);
    expectBoundedBudget(userResult.text, userResult.stats, DEFAULT_BUDGET);
    assert.equal(userResult.text.includes("user: U10"), true);
    assert.equal(userResult.text.includes("user: U0"), false);
    assert.equal(userResult.stats.hardCapTriggered, false);

    const assistants = Array.from({ length: 11 }, (_item, index) =>
      turn("assistant", `A${String(index)}`),
    );
    const assistantResult = budgetRecentTurns(assistants, DEFAULT_BUDGET, zhMarkers);
    expectBoundedBudget(assistantResult.text, assistantResult.stats, DEFAULT_BUDGET);
    assert.equal(assistantResult.text.includes("assistant: A10"), true);
    assert.equal(assistantResult.text.includes("assistant: A0"), false);
    assert.equal(assistantResult.stats.hardCapTriggered, false);
  });

  it("g 字节高水位：较窄 H 下多字节记录也满足 UTF-8 字节 ≤H、条数 ≤Hm", () => {
    const budget: RecentTurnsBudget = { maxMessages: 4, maxBytes: 400, maxTurnBytes: 120 };
    const records = Array.from({ length: 12 }, (_item, index) =>
      turn(index % 2 === 0 ? "user" : "assistant", `汉😀${String(index)} `.repeat(6)),
    );
    const result = budgetRecentTurns(records, budget, zhMarkers);
    expectBoundedBudget(result.text, result.stats, budget);
    assert.equal(result.stats.reason, "budget");
    assert.equal(result.stats.hardCapTriggered, false);
    assert.equal(result.text.startsWith(`${OMITTED_MARKER}\n`), true);
    assert.equal(wellFormed(result.text), true);
  });
});

describe("锚点保护与低水位例外", () => {
  it("两条近满额受保护锚点被挡住时可 >L，但必须 ≤H、≤Lm 且锚点原文保留", () => {
    const budget = DEFAULT_BUDGET;
    const oldUser = nearFullLine(turn("user", ""), DEFAULT_BUDGET.maxTurnBytes);
    const oldAssistant = nearFullLine(turn("assistant", ""), DEFAULT_BUDGET.maxTurnBytes);
    const lastAssistant = {
      ...nearFullLine(turn("assistant", ""), DEFAULT_BUDGET.maxTurnBytes),
      text: `lastA${"x".repeat(DEFAULT_BUDGET.maxTurnBytes - utf8ByteLength("assistant: lastA"))}`,
    };
    const lastUser = {
      ...nearFullLine(turn("user", ""), DEFAULT_BUDGET.maxTurnBytes),
      text: `lastU${"x".repeat(DEFAULT_BUDGET.maxTurnBytes - utf8ByteLength("user: lastU"))}`,
    };
    const records = [oldUser, oldAssistant, lastAssistant, lastUser];
    const result = budgetRecentTurns(records, budget, zhMarkers);
    const bytes = utf8ByteLength(result.text);
    assert.ok(bytes > L_DEFAULT, `仅剩锚点时可高于低水位 L=${L_DEFAULT}，实际 ${bytes}`);
    assert.ok(bytes <= H_DEFAULT, `必须 ≤H，实际 ${bytes}`);
    assert.equal(result.stats.includedMessages, 2);
    assert.equal(result.stats.omittedMessages, 2);
    assert.equal(result.stats.hardCapTriggered, false, "正常高水位被锚点挡住，不走硬上限");
    assert.equal(result.stats.anchorTrimmedMessages, 0);
    assert.equal(result.stats.reason, "budget");
    assert.equal(
      result.text.includes(normalizedLine(lastAssistant)),
      true,
      "最后 assistant 锚点逐字保留",
    );
    assert.equal(result.text.includes(normalizedLine(lastUser)), true, "最新 user 锚点逐字保留");
    assert.equal(result.text.includes("oldA"), false);
  });
});

describe("锚点跨度硬上限回退", () => {
  it("最新 user 后夹大量中间 assistant、最后 assistant 为最新记录 → 只留两锚点", () => {
    const budget = DEFAULT_BUDGET;
    const records: RecentTurnRecord[] = [nearFullLine(turn("user", ""), budget.maxTurnBytes)];
    for (let index = 0; index < 10; index += 1) {
      const raw = nearFullLine(turn("assistant", ""), budget.maxTurnBytes);
      records.push({
        ...raw,
        text: `A${String(index).padStart(2, "0")}${"y".repeat(budget.maxTurnBytes - utf8ByteLength("assistant: A00"))}`,
      });
    }
    const result = budgetRecentTurns(records, budget, zhMarkers);
    expectBoundedBudget(result.text, result.stats, budget);
    assert.equal(result.stats.hardCapTriggered, true);
    assert.equal(result.stats.reason, "hard-cap");
    assert.equal(result.stats.truncated, true);
    assert.equal(result.stats.includedMessages, 2, "硬上限后只剩两枚锚点");
    assert.equal(result.stats.omittedMessages, 9, "omittedMessages 为总淘汰数");
    assert.equal(result.stats.anchorTrimmedMessages, 9, "硬上限删除的非保护中间记录全部计数");
    assert.equal(result.text.startsWith(`${OMITTED_MARKER}\n`), true);
    const first = records.at(0);
    const last = records.at(-1);
    assert.ok(first !== undefined && last !== undefined);
    assert.equal(result.text.includes(normalizedLine(first)), true);
    assert.equal(result.text.includes(normalizedLine(last)), true);
    assert.ok(
      result.text.indexOf(normalizedLine(first)) < result.text.indexOf(normalizedLine(last)),
    );
    assert.equal(result.text.includes("A00"), false);
    assert.equal(result.text.includes("A08"), false);
  });

  it("最新记录为 user 的锚点跨度病态：保留最后 assistant 与最新 user，删中间 user", () => {
    const budget = DEFAULT_BUDGET;
    const assistant = nearFullLine(turn("assistant", ""), budget.maxTurnBytes);
    const users = Array.from({ length: 4 }, (_item, index) => ({
      ...nearFullLine(turn("user", ""), budget.maxTurnBytes),
      text: `U${String(index)}${"z".repeat(budget.maxTurnBytes - utf8ByteLength("user: U0"))}`,
    }));
    const records = [assistant, ...users];
    const result = budgetRecentTurns(records, budget, zhMarkers);
    expectBoundedBudget(result.text, result.stats, budget);
    assert.equal(result.stats.hardCapTriggered, true);
    assert.equal(result.stats.reason, "hard-cap");
    assert.equal(result.stats.includedMessages, 2);
    assert.equal(result.stats.omittedMessages, 3);
    assert.equal(
      result.stats.anchorTrimmedMessages,
      3,
      "只计非保护中间 user；首条 assistant 为保护锚点",
    );
    const latestUser = users.at(-1);
    assert.ok(latestUser !== undefined);
    assert.equal(result.text.includes(normalizedLine(assistant)), true);
    assert.equal(result.text.includes(normalizedLine(latestUser)), true);
    assert.equal(result.text.includes("user: U0"), false);
    assert.equal(result.text.includes("user: U2"), false);
    assert.ok(
      result.text.indexOf(normalizedLine(assistant)) <
        result.text.indexOf(normalizedLine(latestUser)),
    );
  });

  it("仅 user 历史越线：非保护旧记录可正常前端淘汰，不触发硬上限", () => {
    const budget: RecentTurnsBudget = { maxMessages: 2, maxBytes: 1000, maxTurnBytes: 100 };
    const records = Array.from({ length: 6 }, (_item, index) =>
      turn("user", `消息${String(index)}`),
    );
    const result = budgetRecentTurns(records, budget, zhMarkers);
    expectBoundedBudget(result.text, result.stats, budget);
    assert.equal(result.stats.hardCapTriggered, false);
    assert.equal(result.stats.includedMessages, 2);
    assert.equal(result.stats.omittedMessages, 4);
    assert.equal(result.stats.anchorTrimmedMessages, 0);
    assert.equal(result.text.startsWith(`${OMITTED_MARKER}\n`), true);
    assert.equal(result.text.endsWith("user: 消息5"), true);
  });

  it("二级兜底（未校验预算）：最新为 assistant 时丢弃 lastUser，只保留最新 assistant", () => {
    const markerBytes = utf8ByteLength(OMITTED_MARKER);
    const lineUser = "user: U";
    const lineAssistant = "assistant: A";
    assert.ok(utf8ByteLength(lineAssistant) > utf8ByteLength(lineUser));
    const budget: RecentTurnsBudget = {
      maxMessages: 1,
      maxBytes: markerBytes + 15,
      maxTurnBytes: 100,
    };
    const records = [turn("user", "U"), turn("assistant", "A")];
    const result = budgetRecentTurns(records, budget, zhMarkers);
    expectBoundedBudget(result.text, result.stats, budget);
    assert.equal(result.stats.hardCapTriggered, true);
    assert.equal(result.stats.reason, "hard-cap");
    assert.equal(result.stats.includedMessages, 1);
    assert.equal(result.stats.omittedMessages, 1);
    assert.equal(result.stats.anchorTrimmedMessages, 0, "一级未删非保护；二级丢弃的是保护锚点");
    assert.equal(result.text, `${OMITTED_MARKER}\n${lineAssistant}`);
  });

  it("最终兜底：最新为 user 时只留最新记录；单条仍 >H 时返回空串并标 hard-cap", () => {
    const markerBytes = utf8ByteLength(OMITTED_MARKER);
    const budget: RecentTurnsBudget = {
      maxMessages: 1,
      maxBytes: markerBytes + 15,
      maxTurnBytes: 100,
    };
    const two = budgetRecentTurns([turn("assistant", "A"), turn("user", "U")], budget, zhMarkers);
    expectBoundedBudget(two.text, two.stats, budget);
    assert.equal(two.text, `${OMITTED_MARKER}\nuser: U`);
    assert.equal(two.stats.hardCapTriggered, true);
    assert.equal(two.stats.includedMessages, 1);
    assert.equal(two.stats.omittedMessages, 1);

    const tinyBudget: RecentTurnsBudget = {
      maxMessages: 8,
      maxBytes: 10,
      maxTurnBytes: 100,
    };
    const huge = turn("user", "这是一条超过十个字节的草稿内容");
    const empty = budgetRecentTurns([huge], tinyBudget, zhMarkers);
    assert.equal(empty.text, "");
    assert.equal(empty.stats.includedMessages, 0);
    assert.equal(empty.stats.omittedMessages, 1);
    assert.equal(empty.stats.includedBytes, 0);
    assert.equal(empty.stats.estimatedTokensHeuristic, 0);
    assert.equal(empty.stats.truncated, true);
    assert.equal(empty.stats.hardCapTriggered, true);
    assert.equal(empty.stats.reason, "hard-cap");
  });

  it("草稿从不参与预算：传入记录里只有历史，标注不含动态数量/草稿文本", () => {
    const result = budgetRecentTurns(shortConversation(20), DEFAULT_BUDGET, zhMarkers);
    assert.equal(result.text.includes("草稿"), false);
    assert.equal(result.text.includes("20"), false, "省略标注不带动态数量");
    assert.equal(result.text.includes("条"), false);
    assert.equal(result.stats.includedMessages + result.stats.omittedMessages, 20);
  });
});

describe("目录摘要 64 KiB 行级上限", () => {
  it("未超限：逐字节不变，truncated=false", () => {
    const lines = ["当前目录: /w", "文件 1 个, 目录 1 个", "📁 sub/", "📄 a.ts (12B)"];
    const original = lines.join("\n");
    const fitted = fitContextSummary(lines);
    assert.equal(fitted.text, original);
    assert.equal(fitted.bytes, utf8ByteLength(original));
    assert.equal(fitted.truncated, false);
    const viaString = limitContextSummary(original);
    assert.deepEqual(viaString, fitted);
  });

  it("超过 64 KiB 默认上限：保留头部整行、下一行整行会超即停，固定尾注计入上限", () => {
    const lines = ["当前目录: /w", "文件 5000 个, 目录 0 个"];
    for (let index = 0; index < 5000; index += 1) {
      lines.push(
        `📄 file-${String(index).padStart(4, "0")}.ts (1B)   ↳ export const v${String(index)} = 1;`,
      );
    }
    const fitted = fitContextSummary(lines);
    assert.equal(fitted.truncated, true);
    assert.ok(fitted.bytes <= CONTEXT_SUMMARY_MAX_BYTES);
    assert.equal(utf8ByteLength(fitted.text), fitted.bytes);
    assert.equal(fitted.text.endsWith(`\n${CONTEXT_SUMMARY_TRUNCATION_NOTE}`), true);
    assert.equal(fitted.text.split(CONTEXT_SUMMARY_TRUNCATION_NOTE).length - 1, 1);
    assert.equal(fitted.text.startsWith(`${lines[0]}\n${lines[1]}\n${lines[2] ?? ""}`), true);
    const bodyLines = fitted.text
      .slice(0, -`\n${CONTEXT_SUMMARY_TRUNCATION_NOTE}`.length)
      .split("\n");
    assert.ok(bodyLines.length < lines.length);
    for (const line of bodyLines) {
      assert.equal(lines.includes(line), true, "除尾注外每行都必须是输入里的完整整行");
    }
    assert.equal(fitted.text.includes("按条数省略"), false, "不含动态省略数");
  });

  it("整行边界：下一行整行放得下就保留，放不下就停（不取半行）", () => {
    const noteBytes = utf8ByteLength(CONTEXT_SUMMARY_TRUNCATION_NOTE);
    const line1 = "a".repeat(100);
    const line2 = "b".repeat(100);
    const line3 = "c".repeat(100);
    const head2 = utf8ByteLength(`${line1}\n${line2}`);
    const maxWithTwo = noteBytes + 1 + head2;
    const fitted = fitContextSummary([line1, line2, line3], maxWithTwo);
    assert.equal(fitted.truncated, true);
    assert.equal(fitted.text, `${line1}\n${line2}\n${CONTEXT_SUMMARY_TRUNCATION_NOTE}`);
    assert.equal(fitted.bytes, maxWithTwo);

    const oneMore = maxWithTwo + 1;
    const noFit = fitContextSummary([line1, line2, line3], oneMore);
    assert.equal(
      noFit.text,
      `${line1}\n${line2}\n${CONTEXT_SUMMARY_TRUNCATION_NOTE}`,
      "line3 仍放不下就停",
    );
  });

  it("单行本身超限：UTF-8 安全取前缀 + 固定尾注，不拆多字节/代理对", () => {
    const hugeLine = `${"汉".repeat(30)}${"😀".repeat(40)}`;
    const fitted = limitContextSummary(hugeLine, 160);
    assert.equal(fitted.truncated, true);
    assert.ok(fitted.bytes <= 160);
    assert.equal(fitted.text.endsWith(`\n${CONTEXT_SUMMARY_TRUNCATION_NOTE}`), true);
    const prefix = fitted.text.slice(0, -`\n${CONTEXT_SUMMARY_TRUNCATION_NOTE}`.length);
    assert.equal(hugeLine.startsWith(prefix), true, "前缀来自原行开头");
    assert.equal(prefix.length > 0, true);
    assert.equal(wellFormed(fitted.text), true);
    assert.equal(fitted.bytes, utf8ByteLength(fitted.text));
  });

  it("超长第二行不取半行：保留首行 + 尾注", () => {
    const first = "当前目录: /w";
    const huge = `📄 ${"x".repeat(500)}`;
    const fitted = fitContextSummary([first, huge], 160);
    assert.equal(fitted.text, `${first}\n${CONTEXT_SUMMARY_TRUNCATION_NOTE}`);
  });

  it("幂等：封顶输出再次调用逐字节不变，不二次追加尾注；字符串入口等价", () => {
    const lines = Array.from({ length: 200 }, (_item, index) => `📄 item-${String(index)} (1B)`);
    const once = fitContextSummary(lines, 800);
    assert.equal(once.truncated, true);
    const twice = fitContextSummary(once.text.split("\n"), 800);
    assert.equal(twice.text, once.text);
    assert.equal(twice.truncated, false, "已合规文本不再触发裁剪");
    const stringTwice = limitContextSummary(once.text, 800);
    assert.equal(stringTwice.text, once.text);
    assert.equal(stringTwice.bytes, once.bytes);
  });

  it("极小上限与空输入：仍保证输出字节 ≤ 上限", () => {
    assert.deepEqual(fitContextSummary(["abc"], 0), { text: "", bytes: 0, truncated: true });
    const noteShort = fitContextSummary(["this line is definitely longer than five"], 5);
    assert.equal(noteShort.truncated, true);
    assert.ok(noteShort.bytes <= 5);
    assert.equal(wellFormed(noteShort.text), true);
    const empty = fitContextSummary([]);
    assert.equal(empty.text, "");
    assert.equal(empty.truncated, false);
    assert.equal(limitContextSummary("").text, "");
  });
});
