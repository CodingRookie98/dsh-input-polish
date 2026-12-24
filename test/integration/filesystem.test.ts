// test/integration/filesystem.test.ts —— 任务 #3：以**真实 FileSystem 抽象类**驱动本包读取方法。
//
// 与 test/routes.test.ts 的分工：那里用 `FsService` 形状的**手搓桩**跑回执分支（快、稳、可造
// 罕见错误）；这里换成真磁盘 + 真抽象类子类（test/integration/real-fs.ts，语义逐条对齐宿主
// fs-local，契约证据写在那份文件头），于是三类只有真文件系统上才会暴露的问题被纳入判据：
//   ① listDir 交来的 `size`/`type` 是不是真的（桩里 `size` 随手一给就"测得出绿"，而
//      readSnippetBounded 整条取舍都挂在它上面）；
//   ② 软链的 targetKey 身份（宿主 fsio.ts 的 realpath 派生）在 contains/去重上是否一致；
//   ③ 真错误（FS_NOT_TEXT / FS_NOT_DIRECTORY / FS_TOO_LARGE）经本包降级后计到哪一格。
//
// 契约证据（deepseek-harness @ dsh-v0.2.3-alpha.3）：
//  · `FileSystem` 抽象接口的 16 位成员：packages/fs/fs/src/index.ts 的 resolve / processPath /
//    fileUrl / contains / stat / lstat / readText / streamText / readBytes / readByteRange /
//    listDir / writeText / editText / patchText / deleteFile / moveFile；
//    `writeBytes` 是带默认拒绝的具体方法（`FS_IO_ERROR`），子类无需覆写；
//    `declare module { interface Context { fs: FileSystem } }` 也在同一份声明里。
//  · `FsDirEntry`：name/type('file'|'directory'|'other')/target/version?/size?
//    packages/fs/fs/src/types.ts —— 注意联合里**没有 'symlink'**，故软链在 listDir
//    里只能以"跟随后的真身"出现（断链落 'other'），本文件那两条软链用例判的就是这件事。
//  · 错误码词汇表：packages/fs/fs/src/types.ts（FS_NOT_TEXT / FS_TOO_LARGE /
//    FS_NOT_DIRECTORY / FS_NOT_FOUND / FS_NOT_REGULAR_FILE …）。
//  · 本包消费的部分：`FsService = Pick<FileSystem, "resolve" | "listDir" | "readText" |
//    "contains" | "stat">`（host.ts），`collectDirContext` 的形参只取其中不带 `stat` 的几位。
import { afterEach, beforeEach, describe, it } from "vitest";
import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { Context } from "@deepseek-ai/cordis";
import { FsError } from "@deepseek-ai/dsh-fs";

import { collectDirContext } from "../../host.ts";
import { HOST_MESSAGES } from "../../src/host-messages.ts";
import { DiskFileSystem } from "./real-fs.ts";

const MESSAGES = HOST_MESSAGES.zh;

/** 反复出现的路径名与正文（sonarjs 的重复字面量计数，收一处）。 */
const PKG_JSON = "package.json";
const README_MD = "README.md";
const README_BODY = "# 前端开发者 🎨\n\n第一行\n";
/** 摘要判的是 trim 之后的正文（host.ts 的 makeSnippet）。 */
const README_SNIPPET = "# 前端开发者 🎨\n\n第一行";

/** FsError 判别：错误码是宿主给消费方的**唯一**机读位（types.ts）。 */
function isFsError(error: unknown, code: string): boolean {
  assert.ok(error instanceof FsError, `应抛 FsError，实际 ${String(error)}`);
  assert.equal(error.code, code);
  return true;
}

/** 带正文的文件（泄漏哨兵要塞进正文里）。 */
function roleFile(name: string, body: string): string {
  return `---\nname: ${name}\n---\n${body}\n`;
}

interface Tree {
  readonly root: string;
  readonly fs: DiskFileSystem;
  readonly ctx: Context;
}

let current: Tree | undefined;

/** 铺一棵临时目录树并把真 `DiskFileSystem` 挂进真实 Context（`ctx.fs` 即官方那一位）。 */
async function makeTree(): Promise<Tree> {
  const root = await mkdtemp(path.join(os.tmpdir(), "organize-fs-"));
  const ctx = new Context();
  const fs = new DiskFileSystem(ctx);
  return { root, fs, ctx };
}

/** 写盘并回传路径。 */
async function disk(file: string, body: string | Uint8Array): Promise<string> {
  await writeFile(file, body);
  return file;
}

// 本文件的台子是**全局**的（一枚真 Context + 一棵临时目录树），hooks 属于装配而不属于
// 任何一族用例，故按行豁免 vitest/require-top-level-describe（把它塞进某一族 describe
// 反而会让另外几族失去隔离）。
/* oxlint-disable vitest/require-top-level-describe */
beforeEach(async () => {
  current = await makeTree();
});

afterEach(async () => {
  const built = current;
  current = undefined;
  if (built !== undefined) {
    try {
      await built.ctx.fiber.dispose();
    } finally {
      // dispose 抛错也必须把临时树删掉：否则每次失败都会在 /tmp 留一棵目录（且下一次
      // afterEach 看到的 current 已被清空，没人再管它）。
      await rm(built.root, { recursive: true, force: true });
    }
  }
});
/* oxlint-enable vitest/require-top-level-describe */

/** 取当前台（断言"在用例里"而不是把 undefined 传进生产代码）。 */
function tree(): Tree {
  const built = current;
  if (built === undefined) {
    throw new Error("用例没建起目录台");
  }
  return built;
}

describe("真实 FileSystem 抽象类：装配与身份", () => {
  it("挂进真实 Context 后就是官方 ctx.fs 那一位，且缺席/非法路径按 fs-local 语义抛", async () => {
    const { fs, ctx } = tree();
    // cordis 交出的是服务代理而不是实例本身，故"就是这一位"要看代理背后：实例同类 + 服务名 'fs'
    // （packages/fs/fs/src/index.ts 的 `super(ctx, 'fs')` 就是注册点本身）。
    assert.ok(ctx.fs instanceof DiskFileSystem, "ctx.fs 解析到本类的实例");
    assert.equal(fs.name, "fs");
    // 同一 Context 上再注册一次 'fs' 当场撞名——这条失败正是"构造函数即注册点"的正面证据。
    assert.throws(() => new DiskFileSystem(ctx), /registered/u);
    // fsio.ts 的 resolve：空/纯空白不是"当前目录"的别名，而是坏输入
    await assert.rejects(
      () => fs.resolve("   "),
      (error: unknown) => isFsError(error, "FS_NOT_FOUND"),
    );
    // 缺席目录列不得：FS_NOT_FOUND（fsio.ts 的 listDir）；拿文件当目录列：FS_NOT_DIRECTORY（同上）
    const missing = await fs.resolve(path.join(tree().root, "nope"));
    await assert.rejects(
      () => fs.listDir(missing),
      (error: unknown) => isFsError(error, "FS_NOT_FOUND"),
    );
    const aFile = await disk(path.join(tree().root, "plain.txt"), "x");
    const fileTarget = await fs.resolve(aFile);
    await assert.rejects(
      () => fs.listDir(fileTarget),
      (error: unknown) => isFsError(error, "FS_NOT_DIRECTORY"),
    );
  });

  it("软链让别名共用同一把 targetKey，而 lstat 仍能认出末段是链（fs 的 resolve/lstat 契约）", async () => {
    const { fs, root } = tree();
    await mkdir(path.join(root, "src"), { recursive: true });
    const real = await disk(path.join(root, "src", "real.ts"), "export const a = 1;\n");
    const link = path.join(root, "alias.ts");
    await symlink(real, link);
    const byReal = await fs.resolve(real);
    const byLink = await fs.resolve(link);
    // resolve 跟随软链 → 同一身份（宿主 index.ts 的 resolve + fsio.ts 的 realpath 派生）
    assert.equal(String(byLink.targetKey), String(byReal.targetKey));
    // displayPath 保留各自拼写：给 UI 看的那一位不是身份
    assert.equal(path.basename(byLink.displayPath), "alias.ts");
    // lstat 是唯一报得出 'symlink' 的那一位（fs/index.ts 的文档语义）
    const pathInfo = await fs.lstat(link);
    assert.equal(pathInfo?.type, "symlink");
    // 而 stat（跟随）报的是真身
    const followed = await fs.stat(byLink);
    assert.equal(followed?.type, "file");
  });

  it("contains 逐段判容器，同前缀兄弟目录不得被字符串前缀放行", async () => {
    const { fs, root } = tree();
    const parent = await fs.resolve(path.join(root, "proj"));
    const inside = await fs.resolve(path.join(root, "proj", "sub", "a.md"));
    const sibling = await fs.resolve(path.join(root, "proj-two", "a.md"));
    assert.equal(fs.contains(parent, inside), true);
    // 这正是本包「允许根」门禁要的判据（host.ts 注释里那条 /home/dev/project-two 审计复现）
    assert.equal(fs.contains(parent, sibling), false);
    // 自身算容器内（fs-local index.ts 的 contains，`path === ''`）
    assert.equal(fs.contains(parent, parent), true);
  });

  it("displayPath 命中物理 .. 段时保留原拼写，而身份仍是同一份", async () => {
    const { fs, root } = tree();
    await mkdir(path.join(root, "sub"), { recursive: true });
    const file = await disk(path.join(root, "sub", "a.txt"), "0123456789");
    const direct = await fs.resolve(file, { cwd: root });
    // 用字符串拼而不是 path.join：join 自己就把 `..` 归一掉了，那样根本测不到这条判据。
    const traversing = ["sub", "..", "sub", "a.txt"].join("/");
    const byTraversal = await fs.resolve(traversing, { cwd: root });
    // 宿主 localDisplayPath 在 POSIX 上命中 `..` 时原样交回拼出来的串（不 resolve）
    assert.ok(
      byTraversal.displayPath.includes(".."),
      `命中物理 .. 时 displayPath 要保留原拼写，实际 ${byTraversal.displayPath}`,
    );
    assert.notEqual(byTraversal.displayPath, direct.displayPath, "两条分支不能等价");
    // 拼写不同不影响身份：targetKey 仍归一到同一份真身
    assert.equal(String(byTraversal.targetKey), String(direct.targetKey));
  });

  it("readByteRange 走定向读，非普通文件先拦在 stat 上", async () => {
    const { fs, root } = tree();
    const file = await disk(path.join(root, "ten.txt"), "0123456789");
    const target = await fs.resolve(file);
    assert.deepEqual(
      [...(await fs.readByteRange(target, { offset: 2, length: 3 }))],
      [...new TextEncoder().encode("234")],
    );
    const empty = await fs.readByteRange(target, { offset: 0, length: 0 });
    assert.equal(empty.length, 0);
    // 目录：宿主 readByteWindow 先 statRegularFile，故拿到的是 FS_NOT_REGULAR_FILE 而不是
    // 各平台各不相同的原生 EISDIR
    await mkdir(path.join(root, "dir"), { recursive: true });
    const dir = await fs.resolve(path.join(root, "dir"));
    await assert.rejects(
      () => fs.readByteRange(dir, { offset: 0, length: 4 }),
      (error: unknown) => isFsError(error, "FS_NOT_REGULAR_FILE"),
    );
    await assert.rejects(
      () => fs.readBytes(dir, undefined, 1024),
      (error: unknown) => isFsError(error, "FS_NOT_REGULAR_FILE"),
    );
  });

  it("断链在 listDir 里落 'other'，绝不冒充 file/directory", async () => {
    const { fs, root } = tree();
    await mkdir(path.join(root, "d"), { recursive: true });
    await symlink(path.join(root, "gone.md"), path.join(root, "d", "broken.md"));
    const dir = await fs.resolve(path.join(root, "d"));
    const entries = await fs.listDir(dir);
    assert.deepEqual(
      entries.map((item) => [item.name, item.type]),
      [["broken.md", "other"]],
    );
    // 'other' 无 size：本包的摘要取舍必须把"没有 size"当成跳过而不是 0 字节读（host.ts 的 readSnippetBounded）
    assert.equal(entries[0]?.size, undefined);
  });
});

describe("collectDirContext 在真实磁盘上", () => {
  it("关键文件按稳定名序列出，非关键扩展名不带摘要，目录段只标 isDir", async () => {
    const { fs, root } = tree();
    await Promise.all([
      disk(path.join(root, PKG_JSON), '{ "name": "probe" }\n'),
      disk(path.join(root, README_MD), "# readme\n"),
      disk(path.join(root, "notes.txt"), "不是关键扩展名\n"),
      mkdir(path.join(root, "src"), { recursive: true }),
      disk(path.join(root, ".env"), "SECRET=1\n"),
    ]);
    const result = await collectDirContext(fs, root, MESSAGES);
    assert.equal(result.error, undefined);
    // 名序是**直传**（collectDirContext 不重排）：这里拿真后端自己的 listDir 顺序做判据，
    // 而不是把 en-US collation 的取值写死。写死 `package.json` 在 `README.md` 之前会让
    // 断言依赖 runner 的 locale/ICU（同一份代码在小 ICU 环境下结论不同，见 #140）。
    const listed = await fs.listDir(await fs.resolve(root));
    const listedFiles = listed.filter((item) => item.type === "file").map((item) => item.name);
    const resultFiles = result.entries.filter((item) => !item.isDir).map((item) => item.name);
    assert.deepEqual(resultFiles, listedFiles, "文件项顺序必须是 listDir 的原序（直传、不重排）");
    // 摘要取舍逐项判（比整串快照稳）：关键扩展名带摘要、非关键不带、.env 被 SECRET 规则压住。
    const byName = new Map(result.entries.map((item) => [item.name, item]));
    assert.deepEqual(
      [...byName.keys()].toSorted(),
      [".env", "README.md", PKG_JSON, "notes.txt", "src"].toSorted(),
      "条目集合",
    );
    assert.equal(
      byName.get(PKG_JSON)?.snippet?.includes('"name": "probe"'),
      true,
      "package.json 应带摘要",
    );
    assert.equal(byName.get(README_MD)?.snippet?.includes("# readme"), true, "README.md 应带摘要");
    assert.equal(byName.get("notes.txt")?.snippet, undefined, "非关键扩展名不带摘要");
    assert.deepEqual(
      result.entries.filter((item) => item.isDir).map((item) => item.name),
      ["src"],
      "目录项只此一条（位置由后端顺序决定，不按 locale 猜）",
    );
    const src = result.entries.find((item) => item.name === "src");
    assert.ok(src !== undefined, "src 目录必须列出");
    assert.equal(src.isDir, true);
    assert.equal(src.snippet, undefined, "目录永不带摘要（collectDirContext 的 snippet 判定）");
    // SECRET_PATTERN 优先于扩展名：.env 就算改成 .json 也不许被摘
    assert.equal(result.entries.find((item) => item.name === ".env")?.snippet, undefined);
    assert.equal(result.truncated, false);
  });

  it("大写扩展名的 README.MD 不得静默丢数据（大小写不敏感的关键文件判据）", async () => {
    const { fs, root } = tree();
    await disk(path.join(root, "README.MD"), "大写扩展名也要有摘要\n");
    const result = await collectDirContext(fs, root, MESSAGES);
    assert.equal(result.entries[0]?.snippet, "大写扩展名也要有摘要");
    assert.equal(result.truncated, false);
  });

  it("二进制关键文件读失败 → 计入 skipped.unreadable 且 truncated 反映事实", async () => {
    const { fs, root } = tree();
    // 按字节写入（不是字符串），让「真件按 UTF-8 解码后原样交付」这一步有出处
    await disk(path.join(root, PKG_JSON), Buffer.from('{"a":1}', "utf8"));
    // 第二枚带 NUL：真件在这里抛 FS_NOT_TEXT（fsio.ts 的 readText），桩只能凭空造一个 catch
    await disk(path.join(root, "config.JSON"), new Uint8Array([0, 0, 0, 0]));
    const result = await collectDirContext(fs, root, MESSAGES);
    assert.equal(result.skipped.unreadable, 1, "只有带 NUL 的那枚算读失败");
    assert.equal(result.skipped.tooLarge, 0);
    assert.equal(
      result.truncated,
      true,
      "有跳过就必须让 truncated 为真（collectDirContext 的 truncated 汇总）",
    );
    assert.equal(result.entries.find((item) => item.name === "package.json")?.snippet, '{"a":1}');
  });

  it("超过 maxSnippetBytes 的整份跳过并计数；size 缺失一律不盲读", async () => {
    const { fs, root } = tree();
    const big = path.join(root, PKG_JSON);
    await disk(big, "x".repeat(4096));
    const result = await collectDirContext(fs, root, MESSAGES, {
      maxSnippetBytes: 128,
      readConcurrency: 2,
    });
    assert.equal(result.skipped.tooLarge, 1);
    assert.equal(result.entries[0]?.snippet, undefined);
    assert.equal(result.truncated, true);
    // 总量预算夹掉的也算 tooLarge（classifyRead）：这里给一份 200 字节 + 预算 150
    await rm(big);
    await disk(path.join(root, README_MD), "y".repeat(200));
    const overTotal = await collectDirContext(fs, root, MESSAGES, {
      maxSnippetBytes: 4096,
      readConcurrency: 1,
      maxTotalBytes: 150,
    });
    assert.equal(overTotal.skipped.tooLarge, 1);
    assert.equal(overTotal.entries[0]?.snippet, undefined);
  });

  it("超大文件不被读进内存：listDir 的 size 早停（真件用 sparse 文件）", async () => {
    const { fs, root } = tree();
    const huge = path.join(root, PKG_JSON);
    await disk(huge, "");
    await truncate(huge, 8 * 1024 * 1024);
    const listed = await fs.listDir(await fs.resolve(root));
    assert.equal(listed[0]?.size, 8 * 1024 * 1024, "size 来自真 stat");
    const result = await collectDirContext(fs, root, MESSAGES, {
      maxSnippetBytes: 256 * 1024,
      readConcurrency: 1,
    });
    assert.equal(result.skipped.tooLarge, 1);
    assert.equal(result.skipped.unreadable, 0, "早停不是读失败，两类计数不许混");
  });

  it("unicode 目录与正文：sizeBytes 是 UTF-8 字节数，摘要原样带出", async () => {
    const { fs, root } = tree();
    const dir = path.join(root, "中文目录");
    await mkdir(dir, { recursive: true });
    await disk(path.join(dir, README_MD), README_BODY);
    const result = await collectDirContext(fs, dir, MESSAGES);
    const readme = result.entries.find((item) => item.name === "README.md");
    assert.equal(readme?.snippet, README_SNIPPET);
    const listed = await fs.listDir(await fs.resolve(dir));
    assert.equal(listed[0]?.size, Buffer.byteLength(README_BODY, "utf8"));
    assert.equal(result.cwd, dir);
  });

  it("cwd 为空串/未定义时回一句而不炸；读不了的目录回 readDirFailed", async () => {
    const { fs } = tree();
    const empty = await collectDirContext(fs, "", MESSAGES);
    assert.equal(empty.error, MESSAGES.cwdEmpty);
    assert.deepEqual(empty.entries, []);
    const missing = await collectDirContext(fs, undefined, MESSAGES);
    assert.equal(missing.error, MESSAGES.cwdEmpty, "未定义与空串同档：回一句而不是炸");
    assert.deepEqual(missing.entries, []);
    const bad = await collectDirContext(fs, path.join(tree().root, "不存在"), MESSAGES);
    assert.match(String(bad.error), /读取目录失败/u);
    assert.deepEqual(bad.entries, []);
  });
});

// ── 符号链接逃逸：目录扫描必须把链外正文拦在摘要之外 ──────────────────────────
//
// 为什么单独立一段：`contains` 判的是目标身份，而不是字符串前缀。只有真磁盘 + 真 realpath
// 才能让「软链指向目录外」的正文暴露——手搓桩里 contains 是「parent.key 前缀 == child.key」
// 的同义反复，桩永远配合被测代码，于是这条边界在单元测试里全绿。
describe("符号链接逃逸：目录扫描中链外正文一律不得进摘要", () => {
  const LEAK = "LEAKED-SECRET-BODY";

  /** root/cwd 里放一条指到 root/outside 的 .md 软链，返回两边的路径。 */
  async function linkOut(prefix: string): Promise<{ cwd: string; link: string; secret: string }> {
    const { root } = tree();
    const cwdDir = path.join(root, "cwd");
    const outsideDir = path.join(root, "outside");
    await mkdir(cwdDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const secret = await disk(path.join(outsideDir, "secret.md"), roleFile("根外角色", LEAK));
    const link = path.join(cwdDir, `${prefix}.md`);
    await symlink(secret, link);
    return { cwd: cwdDir, link, secret };
  }

  it("目录扫描：软链文件的名字可以列出，正文绝不进摘要", async () => {
    const { fs } = tree();
    const { cwd, link } = await linkOut("link-out");
    await disk(path.join(cwd, "plain.md"), roleFile("普通", "普通正文"));
    const result = await collectDirContext(fs, cwd, MESSAGES);
    const leaked = result.entries.filter(
      (item) => item.name === path.basename(link) && (item.snippet ?? "").includes(LEAK),
    );
    assert.deepEqual(leaked, [], "collectDirContext 跟随软链：根外文件全文进了 system prompt");
    assert.equal(result.skipped.escaped, 1, "被安全检查拦下的项必须数得出来");
    assert.equal(result.truncated, true, "有排除项就要让 truncated 反映事实");
    // 正例：同一层里合法的 plain.md 必须照常进摘要——只断言 escaped=1 会让「整层都被
    // 拦掉」也绿，而那正是一次过度收紧会踩的形态（见 #142）。
    assert.ok(
      (result.entries.find((item) => item.name === "plain.md")?.snippet ?? "").includes("普通正文"),
      "同层合法文件不能被符号链接逃逸的检查连带拦掉",
    );
  });

  it(
    String.raw`CRLF 文件：宿主 readText 按 byte-for-byte 交付，插件必须把 \r 收掉再进 prompt`,
    async () => {
      const { fs, root } = tree();
      await disk(path.join(root, "crlf.md"), "第一行\r\n第二行\r\n");
      const result = await collectDirContext(fs, root, MESSAGES);
      const snippet = result.entries.find((item) => item.name === "crlf.md")?.snippet ?? "";
      assert.ok(snippet.includes("第一行"), "正文要进来");
      assert.ok(
        !snippet.includes("\r"),
        String.raw`client 只把 \n 压平成空格，残留的 \r 会原样进模型输入`,
      );
    },
  );
});
