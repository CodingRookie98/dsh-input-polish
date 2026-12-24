import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { definePackageConfig } from "@jayyuen66/dsh-plugin-shared/config/vitest.base";

/** POSIX 权限语义（chmod 000 让目录列不出来）只在非 win32、非 root 时成立。 */
const POSIX_PERMISSION_SUITE = process.platform !== "win32" && process.getuid?.() !== 0;

/** POSIX 路径字形（反斜杠是文件名字符）与身份无关：只看平台，root 也照跑。 */
const POSIX_PLATFORM_SUITE = process.platform !== "win32";

/** 平台专属收集面：两个条件各自给一条 glob，必须合成一个数组。 */
const PLATFORM_EXCLUDES = [
  ...(POSIX_PERMISSION_SUITE ? [] : ["test/platform/posix/**"]),
  ...(POSIX_PLATFORM_SUITE ? [] : ["test/platform/posix-platform/**"]),
];

// 公共配置（覆盖率 include/排除表/报告器）在 shared/config/vitest.base.ts 唯一来源；这里只留本包差异。
// setupFiles 是基线 test 块里没有的键：工厂里 `...test` 是键级展开，这一条是新增而非覆盖。
//
// coverage.exclude 直接展开 shared 的公共表：`src/*.generated.ts` 已由 `*.generated.*`
// 规则统一排除，不再在本仓手抄整张表（抄一份就会在基线增删条目时静默漂移）。
// coverageInclude 刻意不列 build-*.mjs 与 scripts/*.mjs：`.mjs` 不在 shared 的
// 全源码 TS 目标集里，列进来只会给 coverage 门增加非 TS 面；它们的行为由各自的测试守。
const sharedConfig: unknown = createRequire(import.meta.url)(
  "@jayyuen66/dsh-plugin-shared/config/vitest.base",
);
const rawExcludes: unknown =
  typeof sharedConfig === "object" && sharedConfig !== null
    ? Reflect.get(sharedConfig, "COVERAGE_EXCLUDES")
    : undefined;
const COVERAGE_EXCLUDES: readonly string[] | undefined =
  Array.isArray(rawExcludes) &&
  rawExcludes.every((item): item is string => typeof item === "string")
    ? rawExcludes
    : undefined;

const base = definePackageConfig({
  coverageInclude: ["host.ts", "src/**/*.ts"],
  // 公共排除表从 shared 取；`src/**/*.generated.ts` 已由 shared 的
  // `*.generated.*` 规则排除。旧版 shared 没有该导出时整块省略，交回旧版基线。
  // 本机技能库 `.agents/` 与团队运行态 `.agent-teams/` 不是本仓源码（与发布/文档门禁同口径），
  // shared 基线排除表未含它们；不显式排除会让 `**/*.ts` 的收集面混入仓外工具文件。
  ...(COVERAGE_EXCLUDES === undefined
    ? {}
    : {
        coverage: {
          exclude: [
            ...COVERAGE_EXCLUDES,
            ".agents/**",
            "**/.agents/**",
            ".agent-teams/**",
            "**/.agent-teams/**",
          ],
        },
      }),
  test: {
    // 用配置文件自身定位：vitest 默认按 cwd 解析相对 setupFiles，从上级目录以
    // `--config` 指定本文件时相对路径会指到不存在的位置，日志账本会静默不安装。
    setupFiles: [fileURLToPath(new URL("test/setup-logs.ts", import.meta.url))],
    // 平台条件只在配置层表达：win32 的 chmod 只翻只读位、root 无视权限位，
    // 这两条目录枚举降级用例在那些环境不收集。两个条件各给一条 glob，这里合成
    // 一个 exclude 数组——同一对象字面量里写两次 `exclude` 时后一个会把前一个覆盖掉。
    ...(PLATFORM_EXCLUDES.length === 0 ? {} : { exclude: PLATFORM_EXCLUDES }),
  },
});

export default defineConfig(base);
