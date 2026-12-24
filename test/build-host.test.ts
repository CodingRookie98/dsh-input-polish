// host.js 构建冒烟 + 防回归锁（产物落「包根」这条不变式是本包的生命线）。
//
// 本包只产出一个宿主产物 host.js，与 host.ts 同目录落在包根；故这里锁四件事：
//   1. shared 的 /tool 导入先收窄 type-only、再拆成 internal/tool/<module> 外部导入，
//      其余跨包依赖保持 external（/client 仍是单例行）；
//   2. 产物里没有 `from "./x.ts"` 残留（残留 = Node 载入即 ERR_UNSUPPORTED…）；
//   3. 产物目录 === host.ts 目录（包根）；
//   4. 构建产物表只有 host.js，不再产出模板数据，host.js 也不再引用模板/角色库/旧身份。
import { describe, it } from "vitest";
import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

import { buildHost, singleEntryChunk } from "../build-host.mjs";
import { hostFreshnessEvidence } from "./host-freshness.ts";

/** 包根（本文件在 test/ 下）。产物必须落在这里，与 host.ts 同目录。 */
const PKG_ROOT = path.dirname(import.meta.dirname);

/** 残留的本地 .ts 模块说明符：`from "./x.ts"` / `from "../y/zz.ts"`。 */
const LOCAL_TS_IMPORT = /from\s*["']\.{1,2}\/[^"']*\.ts["']/u;

/**
 * 从产物 Map 里取某个文件的正文。
 *
 * buildHost() 交回「写到磁盘绝对路径 → 正文」，与 test/host-freshness.ts 的逐字节门禁共用
 * 同一形态，停在旧构建的产物会红。
 *
 * @param artifacts - buildHost() 的返回值
 * @param name - 包根下的产物文件名
 * @returns 该产物的正文
 */
function artifactText(artifacts: Map<string, string>, name: string): string {
  const text = artifacts.get(path.join(PKG_ROOT, name));
  assert.ok(text !== undefined, `buildHost() 没有产出 ${name}`);
  return text;
}

/** 输出守卫测试用的最小 chunk 正文。 */
const CHUNK_CODE = "export {};";

/**
 * 造一个最小输出项；判据只看 type/fileName/isEntry/code。
 * @param type - rolldown 输出项类型
 * @param fileName - 产物文件名
 * @param extra - 该类型需要的其余字段
 * @returns 可交给 singleEntryChunk 的输出项
 */
function outputItem(
  type: string,
  fileName: string,
  extra: Partial<{ isEntry: boolean; code: string }> = {},
): { type: string; fileName: string } & Partial<{ isEntry: boolean; code: string }> {
  return { type, fileName, ...extra };
}

describe("dsh-input-polish host 构建", () => {
  it("产物与最新构建逐字节一致（改 host.ts / src/*.ts 后必须 node build-host.mjs）", async () => {
    const { pkgName, pkgDir, onDisk, built } = await hostFreshnessEvidence(import.meta.url);
    assert.equal(
      onDisk,
      built,
      onDisk === built
        ? "fresh"
        : `[${pkgName}] 产物已过期：host.ts（或其依赖）变更后未重建。请运行：cd ${pkgDir} && node build-host.mjs`,
    );
  });

  it("只产出一个宿主产物 host.js，且落在包根", async () => {
    const artifacts = await buildHost();
    assert.deepEqual(
      [...artifacts.keys()],
      [path.join(PKG_ROOT, "host.js")],
      "宿主产物表只应有一项 host.js",
    );
    for (const file of artifacts.keys()) {
      assert.equal(
        path.dirname(file),
        PKG_ROOT,
        `产物 ${path.basename(file)} 必须落在包根：与 host.ts 同目录，import.meta.dirname 的语义才一致`,
      );
    }
    const landed = await stat(path.join(PKG_ROOT, "host.js"));
    assert.equal(landed.isFile(), true, "host.js 已产出（pnpm run build）");
  });

  it("产物里 shared /tool 已拆成 internal/tool 外部导入，其余跨包依赖保持 external", async () => {
    const text = artifactText(await buildHost(), "host.js");
    // shared 的 `/tool` 在构建期被拆成 `internal/tool/<module>` 的具名外部导入；
    // 整条 barrel 不应残留，实现也不应被内联。
    // `/client` 是宿主模块表里的单例行，仍必须 external。
    assert.ok(
      !/"@jayyuen66\/dsh-plugin-shared\/tool"/u.test(text),
      "shared/tool 整条 barrel 不应残留在产物里",
    );
    assert.ok(
      text.includes('"@jayyuen66/dsh-plugin-shared/internal/tool/'),
      "shared 的具名导入应保留为 internal/tool/<module> 外部说明符",
    );
    // 压缩档下 import 语句没有空格（`import{a}from"x"`），所以判据一律按 `from\s*["']` 匹配。
    assert.ok(
      /from\s*["']@deepseek-ai\/dsh-brand["']/u.test(text),
      "dsh-brand 必须外部化（做法 A：值导入落 peerDependencies、不进 dependencies，内联=复制官方构造器）",
    );
    assert.ok(!/^function brandString\(/mu.test(text), "产物不得内联 brandString 的函数体");
    // 设置 schema 引擎 = 宿主 fork 的 schemastery：0.1.7 的 `.volatile()` 只有它有实现，
    // 公共包既没有该方法、解析出的 volatile 字段也仍是普通值（读不到设置卡写进去的值）。
    assert.ok(
      /from\s*["']@deepseek-ai\/schemastery["']/u.test(text),
      "@deepseek-ai/schemastery（宿主 fork，设置 schema 引擎）必须以裸说明符留在产物里",
    );
    // 反向锁：不得退回公共 schemastery。
    assert.ok(
      !/from\s*["']schemastery["']/u.test(text),
      "host.js 不得再值导入公共 schemastery（0.1.7 volatile 解析只在宿主 fork 里）",
    );
  });

  it("产物里没有本地 .ts说明符残留", async () => {
    for (const [file, text] of await buildHost()) {
      assert.equal(
        text.search(LOCAL_TS_IMPORT),
        -1,
        `${path.basename(file)} 残留 ./x.ts 会让 Node 载入即抛错`,
      );
    }
  });

  it("不再产出或引用模板数据、角色库与旧身份", async () => {
    const artifacts = await buildHost();
    const host = artifactText(artifacts, "host.js");
    for (const marker of [
      "templates.data.mjs",
      "DEFAULT_TEMPLATES",
      "importTemplates",
      "AGENTS_DIR",
      "dir-prep-organize",
      "dirPrepOrganize",
    ]) {
      assert.equal(host.includes(marker), false, `host.js 不应残留模板/旧身份标记 ${marker}`);
    }
    assert.equal(
      existsSync(path.join(PKG_ROOT, "templates.data.mjs")),
      false,
      "templates.data.mjs 不再产出",
    );
    assert.equal(existsSync(path.join(PKG_ROOT, "agents")), false, "agents/ 角色库已删除");
  });
});

describe("单文件产物的输出守卫", () => {
  it("拒绝多个 chunk：单文件产物不能静默丢掉第二个", () => {
    const output = [
      outputItem("chunk", "host.js", { isEntry: true, code: CHUNK_CODE }),
      outputItem("chunk", "chunk-abc.js", { isEntry: false, code: CHUNK_CODE }),
    ];
    assert.throws(() => singleEntryChunk(output, "host.ts"), /2 项输出/u);
  });

  it("拒绝 asset：单文件产物没有写到磁盘 asset 的位置", () => {
    const output = [
      outputItem("chunk", "host.js", { isEntry: true, code: CHUNK_CODE }),
      outputItem("asset", "x.css"),
    ];
    assert.throws(() => singleEntryChunk(output, "host.ts"), /2 项输出/u);
  });

  it("拒绝非 entry 的单个 chunk", () => {
    const output = [outputItem("chunk", "chunk-abc.js", { isEntry: false, code: CHUNK_CODE })];
    assert.throws(() => singleEntryChunk(output, "host.ts"), /entry chunk/u);
  });

  it("接受唯一的 entry chunk", () => {
    const output = [outputItem("chunk", "host.js", { isEntry: true, code: CHUNK_CODE })];
    const chunk = singleEntryChunk(output, "host.ts");
    assert.equal(chunk.code, CHUNK_CODE);
  });
});

describe("读取方法基座的外部化（dsh-typert-protocol）", () => {
  it("remote 标记与服务基类保持裸说明符，不被复制进本包产物", async () => {
    const out = artifactText(await buildHost(), "host.js");
    assert.ok(
      /from\s*["']@deepseek-ai\/dsh-typert-protocol["']/u.test(out),
      "dsh-typert-protocol 必须外部化",
    );
    assert.ok(!/^class TypertRemoteService\b/mu.test(out), "产物不得内联 TypertRemoteService");
  });
});

describe("remote 方法的 wire 名不被 mangle 压掉", () => {
  it("带参方法的形参名保持原名（build-host.mjs 的 mangle.reserved 生效）", async () => {
    const out = artifactText(await buildHost(), "host.js");
    // Typert 在没有 strict 定义时按 `Function.prototype.toString` 读形参名当 wire 名；
    // reserved 漏一个名字，产物里它就是单字母，客户端按原名发、宿主按短名收，每次调用
    // 都被 `gateway/arguments-invalid` 拒绝，而构建与其余门禁全绿。无参方法没有 wire 名，
    // 不在本判据里。
    const expected: readonly (readonly [method: string, params: string])[] = [
      ["context", "request"],
      // 客户端 src/remote.ts 的 model descriptor 也写 request；两半必须同字。
      ["model", "request"],
      ["organize", "request"],
    ];
    for (const [method, params] of expected) {
      assert.ok(
        new RegExp(String.raw`\b${method}\(${params}\)`, "u").test(out),
        `${method} 的形参名应保持「${params}」，实际被压缩改写了`,
      );
    }
  });
});
