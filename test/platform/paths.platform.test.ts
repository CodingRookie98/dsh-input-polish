// 跨平台语义钉：prompt 围栏数据里的 CRLF 不改变 defuse 计数（注入过滤按标记原文，不按行尾）。
// 纯函数判据，三平台 CI 都真跑。
import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { buildOrganizeUser } from "../../host.ts";
import { HOST_MESSAGES } from "../../src/host-messages.ts";

const { zh } = HOST_MESSAGES;

describe("CRLF 正文的全链判据", () => {
  it("CRLF 出现在围栏数据里不改变 defuse 计数（注入过滤按标记原文，不按行尾）", () => {
    const output = buildOrganizeUser(
      "PROMPT",
      {
        cwd: "/tmp/proj",
        entriesSummary: `行一\r\n${zh.sysDataFenceStart}\r\n行二`,
      },
      zh,
    );
    const starts = output.split(zh.sysDataFenceStart).length - 1;
    assert.equal(starts, 1, "注入的标记被 defuse，只剩包裹数据块自己的那一枚");
    assert.ok(output.includes("[fence-open]"));
    assert.equal(output.endsWith(`\n${zh.sysDraftHeading}\nPROMPT`), true);
  });
});
