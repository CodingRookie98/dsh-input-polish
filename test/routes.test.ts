// createRemotePayloads + apply 的载荷与装配契约测试。
//
// 覆盖面：
//   · 三个载荷入口（context / model / organize）的业务回执：服务缺失降级、坏形状请求、
//     目录收集跳过计数、模型解析（活线优先/旧版回落/默认回落）、润色主链路（user 围栏、
//     流式聚合、错误回执、roleText 不再生效）。
//   · apply 装配：settings 页面策略登记一次且 owner 是本插件 fiber / 设置面缺席与形状不符
//     的守卫 / describe 抛错回落中文 / 官方 locale 偏好现读并即时切换 / 单实例让路 /
//     三个惰性服务 getter 的命中与未命中两支。
//
// 传输层由宿主 /api 网关接手：本文件直接驱动 createRemotePayloads 与注册后的 Remote
// 服务，不再模拟 HTTP 请求。
import { describe, it } from "vitest";
import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { brandString } from "@deepseek-ai/dsh-brand";
import { LOCALE_SETTINGS_NAMESPACE } from "@jayyuen66/dsh-plugin-shared/tool";
import { remoteMethods } from "@deepseek-ai/dsh-typert-protocol";
import {
  apply,
  createRemotePayloads,
  InputPolishRemoteService,
  INPUT_POLISH_REMOTE_NAMESPACE,
  liveModelOf,
  resolveOrganizeModel,
} from "../host.ts";
import type {
  Config,
  DerivedMessageView,
  FsDirEntry,
  FsService,
  FsTarget,
  LlmService,
  LlmStreamOptions,
  RouteDeps,
  SessionLike,
  SessionsService,
  StreamChunk,
} from "../host.ts";
import { HOST_MESSAGES } from "../src/host-messages.ts";
import {
  POLISH_USAGE_LOG_PREFIX,
  UsageMonitor,
  type PolishUsageObserver,
  type PolishUsageRecord,
} from "../src/usage-record.ts";
import {
  CONTEXT_SUMMARY_MAX_BYTES,
  CONTEXT_SUMMARY_TRUNCATION_NOTE,
  fitContextSummary,
  minimumRecentTurnBytes,
  minimumRecentTurnsBlockBytes,
  utf8ByteLength,
  type RecentTurnsMarkers,
} from "../src/context-budget.ts";
import { logged } from "./setup-logs.ts";

function returnsNothing(): undefined {
  // 占位：形状要求"取不到值"（会话不存在 / 无需清理动作）
}

/** 以非 Error 值抛出：覆盖 catch 里 String(error) 兜底支。 */
function throwNonError(reason: unknown): void {
  const controller = new AbortController();
  controller.abort(reason);
  controller.signal.throwIfAborted();
}

function textOf(block: unknown): string {
  if (typeof block !== "object" || block === null || !("type" in block)) {
    return "";
  }
  if (block.type !== "text" || !("text" in block)) {
    return "";
  }
  return typeof block.text === "string" ? block.text : "";
}

function containsIn(parent: FsTarget, child: FsTarget): boolean {
  const relative = path.relative(parent.targetKey, child.targetKey);
  return !path.isAbsolute(relative) && relative.split(/[\\/]/u)[0] !== "..";
}

function fsTargetOf(full: string): FsTarget {
  const absolute = path.resolve(full);
  return { targetKey: brandString<FsTarget["targetKey"]>(absolute), displayPath: absolute };
}

/** 会话服务替身：所有 id 都拿到同一个 session（undefined = 会话不存在）。 */
function sessionsReturning(session: SessionLike | undefined): SessionsService {
  return { get: (): SessionLike | undefined => session };
}

/** 会话服务替身：仅 s1 命中给定 cwd，其它 id 不存在。 */
function sessionsOfCwd(cwd: string): SessionsService {
  return {
    get: (sessionId: string): SessionLike | undefined =>
      sessionId === "s1" ? { header: { cwd } } : undefined,
  };
}

/** 会话服务替身：任何 id 都查无会话（cwd 不可确定的失败路径）。 */
const sessionsReturningNone = sessionsReturning(undefined);

/** node:fs 假 fs 服务：直接实现 host 导出的 FsService 契约。 */
function realFsService(): FsService {
  return {
    resolve: async (target: string) => fsTargetOf(target),
    contains: (parent, child) => containsIn(parent, child),
    listDir: async (dir: FsTarget) => {
      const names = await readdir(dir.targetKey, { withFileTypes: true });
      return Promise.all(
        names.map(async (dirent): Promise<FsDirEntry> => {
          const full = path.join(dir.targetKey, dirent.name);
          const target: FsTarget = fsTargetOf(full);
          if (dirent.isDirectory()) {
            return { name: dirent.name, type: "directory", target };
          }
          const fileStat = await stat(full);
          return { name: dirent.name, type: "file", target, size: fileStat.size };
        }),
      );
    },
    readText: async (target: FsTarget) => readFile(target.targetKey, "utf8"),
  };
}

/** listDir 恒返回给定条目的内存 fs。 */
function fsReturning(children: FsDirEntry[]): FsService {
  return {
    resolve: async (target: string) => fsTargetOf(target),
    contains: (parent, child) => containsIn(parent, child),
    listDir: async () => children,
    readText: async () => "",
  };
}

/** 局部依赖表 → 完整 RouteDeps。 */
const depsOf = (partial: Partial<Record<keyof RouteDeps, unknown>>): RouteDeps =>
  ({ ...partial }) as RouteDeps;

/** 模型覆盖测试夹具：返回 RouteDeps 里唯一的 modelOverride 字段。 */
function modelOverrideDeps(
  provider: string,
  model: string,
  reasoningEffort = "",
): Pick<RouteDeps, "modelOverride"> {
  return { modelOverride: () => ({ provider, model, reasoningEffort }) };
}

/** 一条正常完成的润色流（text-delta + finish(stop)）。 */
const FINISH_STOP = { type: "finish", reason: { kind: "stop" } } as const;
/** 官方 StreamChunk 的 text 增量判别位。 */
const TEXT_DELTA = "text-delta";
const okStream = {
  async *stream(): AsyncGenerator<StreamChunk> {
    yield { type: TEXT_DELTA, index: 0, text: "已整理" };
    yield FINISH_STOP;
  },
} satisfies LlmService;

/** 取本轮账本里默认用量 sink 打出的 JSON 行（解析结果仅用于断言字段，不参与生产逻辑）。 */
function usageLogPayloads(): Record<string, unknown>[] {
  return logged()
    .filter((record) => record.text.startsWith(POLISH_USAGE_LOG_PREFIX))
    .map((record) => {
      const parsed: unknown = JSON.parse(record.text.slice(POLISH_USAGE_LOG_PREFIX.length));
      assert.ok(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed));
      return parsed as Record<string, unknown>;
    });
}

function ignoreUsageRecord(): undefined {
  /* 占位：本用例不需要 sink 输出 */
}

const silentUsageSink = { write: ignoreUsageRecord };

function historyMessage(role: "user" | "assistant", text: string): DerivedMessageView {
  return {
    role,
    source: { kind: role === "user" ? "user" : "model" },
    content: [{ type: "text", text }],
  };
}

function createRecordingLlm(): {
  readonly calls: LlmStreamOptions[];
  readonly stream: LlmService["stream"];
} {
  const calls: LlmStreamOptions[] = [];
  return {
    calls,
    stream(options: LlmStreamOptions): AsyncIterable<StreamChunk> {
      calls.push(options);
      return okStream.stream();
    },
  };
}

// ── apply 装配的 ctx 替身（提到模块作用域：供多组用例共用）───────────────────

interface ConfigureCall {
  presentation: { auto?: boolean };
  owner: unknown;
}

interface ConfigValue {
  organizeTimeoutMs: number;
  maxSnippetBytes: number;
  readConcurrency: number;
  maxRecentTurns: number;
  maxRecentTurnsBytes: number;
  maxRecentTurnBytes: number;
  organizeProvider: string;
  organizeModel: string;
  organizeReasoningEffort: string;
}

interface Harness {
  effects: (() => (() => void) | undefined)[];
  disposers: (() => void)[];
  configureCalls: ConfigureCall[];
  injected: (readonly string[])[];
  fiber: unknown;
  configValue: ConfigValue;
  describeRows: { ns: string; value: unknown }[];
  describeCalls: unknown[];
  describeThrows?: unknown;
  serviceRegistry: Record<string, unknown>;
}

/** 造一个 ctx 替身：get 从 serviceRegistry 取值，effect 收集 factory 并立即执行，
 *  inject 同步以同一个 ctx 回调一次；reflect.provide 写入并可按 disposer 删除。 */
function harness(overrides: Record<string, unknown> = {}): Harness {
  const env: Harness = {
    effects: [],
    disposers: [],
    configureCalls: [],
    injected: [],
    fiber: { id: "input-polish-fiber" },
    configValue: {
      organizeTimeoutMs: 120_000,
      maxSnippetBytes: 262_144,
      readConcurrency: 8,
      maxRecentTurns: 8,
      maxRecentTurnsBytes: 32_768,
      maxRecentTurnBytes: 8192,
      organizeProvider: "",
      organizeModel: "",
      organizeReasoningEffort: "",
    },
    describeRows: [],
    describeCalls: [],
    serviceRegistry: {
      settings: {
        configure: (presentation: { auto?: boolean }, owner?: unknown) => {
          env.configureCalls.push({ presentation, owner });
          return returnsNothing;
        },
        describe: (options?: unknown) => {
          env.describeCalls.push(options);
          if (env.describeThrows !== undefined) {
            // oxlint-disable-next-line typescript/only-throw-error -- 替身按用例注入任意抛出值（Error 与非 Error 串都要能注入），包成 new Error 就测不到 errorText 的 String 兜底支
            throw env.describeThrows;
          }
          return env.describeRows;
        },
      },
      sessions: sessionsReturningNone,
      fs: fsReturning([]),
      llm: { stream: () => okStream.stream() },
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
      ...overrides,
    },
  };
  return env;
}

interface CtxStub {
  get: (name: string) => unknown;
  effect: (factory: () => (() => void) | undefined, label?: string) => void;
  fiber: unknown;
  inject: (deps: readonly string[], attach: (child: CtxStub) => void) => void;
  reflect: { provide: (name: string, service: unknown) => () => void };
}

function ctxOf(env: Harness): CtxStub {
  const ctx: CtxStub = {
    fiber: env.fiber,
    get: (name: string) => env.serviceRegistry[name],
    effect(factory: () => (() => void) | undefined): void {
      env.effects.push(factory);
      const dispose = factory();
      if (typeof dispose === "function") {
        env.disposers.push(dispose);
      }
    },
    inject: (deps, attach) => {
      env.injected.push(deps);
      attach(ctx);
    },
    reflect: {
      provide(name: string, service: unknown) {
        env.serviceRegistry[name] = service;
        return () => {
          Reflect.deleteProperty(env.serviceRegistry, name);
        };
      },
    },
  };
  return ctx;
}

/** volatile 引用替身：与真实引用同构（cosmokit 的 Volatile<T> 只有一个 get()）。 */
function configOf(value: ConfigValue): Config {
  return {
    organizeTimeoutMs: { get: () => value.organizeTimeoutMs },
    maxSnippetBytes: value.maxSnippetBytes,
    readConcurrency: value.readConcurrency,
    maxRecentTurns: value.maxRecentTurns,
    maxRecentTurnsBytes: value.maxRecentTurnsBytes,
    maxRecentTurnBytes: value.maxRecentTurnBytes,
    organizeProvider: { get: () => value.organizeProvider },
    organizeModel: { get: () => value.organizeModel },
    organizeReasoningEffort: { get: () => value.organizeReasoningEffort },
  };
}

/** 同步版 console 捕获（装配期警告用）。 */
function captureWarnings(method: "warn" | "error", fn: () => void): string[] {
  const original = console[method];
  const seen: string[] = [];
  console[method] = (...args: unknown[]): void => {
    seen.push(args.map(String).join(" "));
  };
  try {
    fn();
  } finally {
    console[method] = original;
  }
  return seen;
}

/** 异步版 console 捕获：只在该用例期间接管，跑完原样装回。 */
async function captureConsole(
  method: "warn" | "error",
  fn: () => void | Promise<void>,
): Promise<string[]> {
  const original = console[method];
  const seen: string[] = [];
  console[method] = (...args: unknown[]): void => {
    seen.push(args.map(String).join(" "));
  };
  try {
    await fn();
  } finally {
    console[method] = original;
  }
  return seen;
}

/** 把 ctx 替身交给 host.apply（host 的 Context 有上百成员，结构替身只能整体收窄）。 */
function applyTo(env: Harness): void {
  // type-escape: 宿主 Context 有上百成员，harness 只造被用到的那几个；整体收窄是结构替身唯一可行的交付方式，apply 之后的注册与效应断言才是真判据
  apply(ctxOf(env) as unknown as Parameters<typeof apply>[0], configOf(env.configValue));
}

interface InputPolishServiceShape {
  context: (request: { sessionId: string }) => Promise<Record<string, unknown>>;
  model: (request: { sessionId: string }) => Record<string, unknown>;
  organize: (request: {
    sessionId: string;
    prompt: string;
    entriesSummary: string;
  }) => Promise<Record<string, unknown>>;
}

/** 取 apply 注册到根上下文的 Remote 服务（输入框与断言共用同一对象）。 */
function serviceOf(env: Harness): InputPolishServiceShape {
  const raw = env.serviceRegistry[INPUT_POLISH_REMOTE_NAMESPACE];
  assert.ok(
    raw instanceof InputPolishRemoteService,
    "apply 必须把 InputPolishRemoteService 注册到根上下文",
  );
  return raw;
}

/** 带 locale 行的 settings 替身：0.1.7 起跨命名空间读只剩 describe()，
 *  host 侧文案语言从它的行里挑 ns === 'locale' 那条的 value 现读。 */
function setLocale(env: Harness, preference: string): void {
  env.describeRows = [{ ns: LOCALE_SETTINGS_NAMESPACE, value: { preference } }];
}

/** 会话替身：s1 命中 cwd，并带回给定消息史（organize 的 recentTurns 路径）。 */
function sessionsWithMessages(
  cwd: string,
  messages: readonly DerivedMessageView[],
): SessionsService {
  return {
    get: (sessionId: string): SessionLike | undefined =>
      sessionId === "s1" ? { header: { cwd }, deriveMessages: () => messages } : undefined,
  };
}

/** 记录一次 organize 实际递进 llm.stream 的 provider/model（活线解析用例共用）。 */
async function organizeModelOf(agent: unknown): Promise<{
  provider?: string | undefined;
  model?: string | undefined;
  reasoningEffort?: string | undefined;
}> {
  const calls: LlmStreamOptions[] = [];
  const recordingLlm = {
    stream(options: LlmStreamOptions): AsyncIterable<StreamChunk> {
      calls.push(options);
      return okStream.stream();
    },
  } satisfies LlmService;
  const payloads = createRemotePayloads(
    depsOf({
      llm: () => recordingLlm,
      sessions: () => sessionsReturning({ header: { cwd: "/w" } }),
      agentDefaultModel: () => ({
        currentSelection: () => ({ provider: "default", model: "default-m" }),
      }),
      agents: () => ({ get: () => agent }),
    }),
    () => HOST_MESSAGES.zh,
  );
  const body = await payloads.organize({ prompt: "x", sessionId: "s" });
  assert.equal(body["ok"], true, JSON.stringify(body));
  const [first] = calls;
  assert.ok(first);
  return { provider: first.provider, model: first.model, reasoningEffort: first.reasoningEffort };
}

describe("context 载荷", () => {
  it("fs 服务缺失 → ok:false", async () => {
    const payloads = createRemotePayloads(
      depsOf({ sessions: () => sessionsReturningNone }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.context("s1");
    assert.equal(body["ok"], false);
    assert.match(String(body["error"]), /fs 服务不可用/u);
  });

  it("sessionId 缺失 → ok:false（无法确定 cwd）", async () => {
    const payloads = createRemotePayloads(
      depsOf({ fs: () => realFsService() }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.context(null);
    assert.equal(body["ok"], false);
    assert.match(String(body["error"]), /cwd/u);
  });

  it("正常路径：cwd/entries/skipped 齐全（回执形状保持五计数）", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "input-polish-ctx-"));
    await writeFile(path.join(root, "a.ts"), "export const x = 1\n");
    await mkdir(path.join(root, "sub"));
    const payloads = createRemotePayloads(
      depsOf({ sessions: () => sessionsOfCwd(root), fs: () => realFsService() }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.context("s1");
    assert.equal(body["ok"], true);
    assert.equal(body["cwd"], root);
    assert.equal(body["truncated"], false);
    const { entries } = body;
    assert.ok(Array.isArray(entries));
    assert.equal(entries.length, 2, "a.ts + sub 两条");
    assert.deepEqual(body["skipped"], {
      tooLarge: 0,
      unreadable: 0,
      deeper: 0,
      unnamed: 0,
      escaped: 0,
    });
  });

  it("collectDirContext 报错 → ok:false 透传", async () => {
    const payloads = createRemotePayloads(
      depsOf({
        sessions: () => sessionsReturning({ header: { cwd: "/no/such/dir-xyz" } }),
        fs: () => realFsService(),
      }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.context("s1");
    assert.equal(body["ok"], false);
    assert.match(String(body["error"]), /读取目录失败/u);
  });

  it("服务 getter 自身抛错 → 收集异常回执", async () => {
    const payloads = createRemotePayloads(
      depsOf({
        fs: () => realFsService(),
        sessions: () => {
          throw new Error("sessions 炸了");
        },
      }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.context("s1");
    assert.equal(body["ok"], false);
    assert.match(String(body["error"]), /收集异常: sessions 炸了/u);
  });

  it("活目录优先于创建期 header.cwd；活目录给不出非空串时回落 header.cwd", async () => {
    const headerRoot = await mkdtemp(path.join(tmpdir(), "input-polish-header-"));
    const liveRoot = await mkdtemp(path.join(tmpdir(), "input-polish-live-"));
    let live: unknown = null;
    const payloads = createRemotePayloads(
      depsOf({
        fs: () => realFsService(),
        sessions: () => sessionsReturning({ header: { cwd: headerRoot } }),
        workingDirectory: () => ({ get: () => live }) as never,
      }),
      () => HOST_MESSAGES.zh,
    );
    const first = await payloads.context("s1");
    assert.equal(first["ok"], true, "缺省 limits 走 DEFAULT_LIMITS");
    assert.equal(first["cwd"], headerRoot, "活目录未给出值时回落 header.cwd");
    live = liveRoot;
    const second = await payloads.context("s1");
    assert.equal(second["cwd"], liveRoot, "活目录压过创建期快照");
  });
});

describe("model 载荷", () => {
  it("服务缺失 → ok:false", () => {
    const payloads = createRemotePayloads(depsOf({}), () => HOST_MESSAGES.zh);
    const body = payloads.model();
    assert.equal(body["ok"], false);
    assert.match(String(body["error"]), /agentDefaultModel/u);
  });

  it("正常：provider/model/reasoningEffort", () => {
    const payloads = createRemotePayloads(
      depsOf({
        agentDefaultModel: () => ({
          currentSelection: () => ({ provider: "p", model: "m", reasoningEffort: "high" }),
        }),
      }),
      () => HOST_MESSAGES.zh,
    );
    const body = payloads.model();
    assert.equal(body["ok"], true);
    assert.equal(body["provider"], "p");
    assert.equal(body["model"], "m");
    assert.equal(body["reasoningEffort"], "high");
  });

  it("currentSelection 抛错 → ok:false（不炸）", () => {
    const payloads = createRemotePayloads(
      depsOf({
        agentDefaultModel: () => ({
          currentSelection: () => {
            throw new Error("selection unavailable");
          },
        }),
      }),
      () => HOST_MESSAGES.zh,
    );
    const body = payloads.model();
    assert.equal(body["ok"], false);
    assert.match(String(body["error"]), /读取模型选择失败: selection unavailable/u);
  });
});

describe("organize 载荷", () => {
  it("模型服务缺失 → 当前无可用模型选择", async () => {
    const payloads = createRemotePayloads(
      depsOf({ llm: () => okStream, sessions: () => sessionsReturning({ header: { cwd: "/w" } }) }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.organize({ prompt: "x", sessionId: "s" });
    assert.equal(body["ok"], false);
    assert.equal(String(body["error"]), "当前无可用模型选择");
  });

  it("llm 服务缺失 → ok:false（不调流）", async () => {
    const payloads = createRemotePayloads(
      depsOf({ sessions: () => sessionsReturning({ header: { cwd: "/w" } }) }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.organize({ prompt: "整理", sessionId: "s" });
    assert.equal(body["ok"], false);
    assert.match(String(body["error"]), /llm 服务不可用/u);
  });

  it("正常：聚合流返回 content（含 effort 全链路；roleText 字段不再被接受）", async () => {
    const calls: LlmStreamOptions[] = [];
    const recordingLlm = {
      stream(options: LlmStreamOptions): AsyncIterable<StreamChunk> {
        calls.push(options);
        return okStream.stream();
      },
    } satisfies LlmService;
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => recordingLlm,
        sessions: () =>
          sessionsWithMessages("/w", [
            { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "上文" }] },
          ]),
        agentDefaultModel: () => ({
          currentSelection: () => ({ provider: "p", model: "m", reasoningEffort: "low" }),
        }),
      }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.organize({
      prompt: "帮我整理",
      sessionId: "s1",
      entriesSummary: "📄 a.ts",
      roleText: "纵深防御",
    });
    assert.equal(body["ok"], true);
    assert.equal(body["content"], "已整理");
    const [firstCall] = calls;
    assert.ok(firstCall, "stream 收到一次调用");
    // 信任序：会话历史 / 目录摘要都是仓库与历史里可控的文本，一律进 user 消息的围栏；
    // system 只留宿主自产的规则与 cwd。
    const system = firstCall.system ?? "";
    const block = firstCall.messages[0]?.content[0];
    const user = textOf(block);
    assert.equal(system.includes("纵深防御"), false, "旧 roleText 字段不得进 system");
    assert.equal(user.includes("参考角色"), false, "roleText 字段已废弃，不再注入角色段");
    assert.ok(user.includes("会话最近对话"), "user 含最近对话");
    assert.ok(user.includes("📄 a.ts"), "user 含目录摘要");
    assert.ok(user.includes("<data>") && user.includes("</data>"), "不可信块有围栏");
    assert.equal(firstCall.reasoningEffort, "low");
    assert.equal(firstCall.purpose, "input-polish");
    assert.equal(Object.hasOwn(firstCall, "sessionId"), false, "不向 llm.stream 传 sessionId");
    assert.equal(firstCall.messages.length, 1, "只发一条 user 消息");
  });

  it("liveModelOf：无会话 id / 无 agents 服务 / 查不到 Agent → undefined（回落默认）", () => {
    const NO_AGENT = undefined;
    assert.equal(liveModelOf(depsOf({}), null), undefined, "无会话 id");
    assert.equal(liveModelOf(depsOf({}), "s"), undefined, "无 agents 服务");
    assert.equal(
      liveModelOf(depsOf({ agents: () => ({ get: () => NO_AGENT }) }), "s"),
      undefined,
      "查不到活 Agent",
    );
  });

  it("会话活线优先于默认模型：agent.model.current()", async () => {
    const got = await organizeModelOf({
      model: { current: () => ({ provider: "live", model: "live-m", reasoningEffort: "high" }) },
      options: { provider: "opt", model: "opt-m" },
    });
    assert.deepEqual(got, { provider: "live", model: "live-m", reasoningEffort: "high" });
  });

  it("旧版 Agent 只有 options → 用 options，不读不存在的 model", async () => {
    const got = await organizeModelOf({ options: { provider: "opt", model: "opt-m" } });
    assert.equal(got.provider, "opt");
    assert.equal(got.model, "opt-m");
  });

  it("current() 还没记录选择 → 回落 options", async () => {
    const noSelection = undefined;
    const got = await organizeModelOf({
      model: { current: () => noSelection },
      options: { provider: "opt", model: "opt-m" },
    });
    assert.equal(got.provider, "opt");
  });

  it("没有活 Agent → 默认模型", async () => {
    const got = await organizeModelOf(undefined);
    assert.equal(got.provider, "default");
    assert.equal(got.model, "default-m");
  });

  it("current() 抛错 → 润色失败回执，不静默换模型", async () => {
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => okStream,
        sessions: () => sessionsReturning({ header: { cwd: "/w" } }),
        agentDefaultModel: () => ({
          currentSelection: () => ({ provider: "default", model: "default-m" }),
        }),
        agents: () => ({
          get: () => ({
            model: {
              current: () => {
                throw new Error("selection unavailable");
              },
            },
          }),
        }),
      }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.organize({ prompt: "x", sessionId: "s" });
    assert.equal(body["ok"], false);
    assert.match(String(body["error"]), /selection unavailable/u);
  });

  it("流以非 Error 值失败 → ok:false 原样回执（errorText 的 String() 支）", async () => {
    const failingLlm = {
      async *stream(): AsyncGenerator<StreamChunk> {
        yield { type: "text-delta", index: 0, text: "x" };
        throwNonError("provider timeout");
        yield { type: "finish", reason: { kind: "stop" } };
      },
    } satisfies LlmService;
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => failingLlm,
        sessions: () => sessionsReturning({ header: { cwd: "/w" } }),
        agentDefaultModel: () => ({ currentSelection: () => ({ provider: "p", model: "m" }) }),
      }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.organize({ prompt: "x", sessionId: "s" });
    assert.equal(body["ok"], false);
    assert.equal(body["error"], "provider timeout", "非 Error 原因按 String() 展示");
  });

  it("deriveMessages 抛错被吞 → recentTurns 回落空串，润色照常成功", async () => {
    const throwingDerive = {
      header: { cwd: "/w" },
      deriveMessages: (): never => {
        throw new Error("derive 炸了");
      },
    } satisfies SessionLike;
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => okStream,
        agentDefaultModel: () => ({ currentSelection: () => ({ provider: "p", model: "m" }) }),
        sessions: () => sessionsReturning(throwingDerive),
      }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.organize({ prompt: "x", sessionId: "s" });
    assert.equal(body["ok"], true);
    assert.equal(body["content"], "已整理");
  });

  it("模型选择服务抛错 → 按无模型选择回执（不把内部异常外泄）", async () => {
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => okStream,
        sessions: () => sessionsReturning({ header: { cwd: "/w" } }),
        agentDefaultModel: () => ({
          currentSelection: (): never => {
            throw new Error("模型选择炸了");
          },
        }),
      }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.organize({ prompt: "x", sessionId: "s" });
    assert.equal(body["ok"], false);
    assert.equal(String(body["error"]), "当前无可用模型选择");
  });

  it("坏形状请求（null / 缺 prompt）走同一条回执：不抛穿", async () => {
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => okStream,
        sessions: () => sessionsReturning({ header: { cwd: "/w" } }),
        agentDefaultModel: () => ({ currentSelection: () => ({ provider: "p", model: "m" }) }),
      }),
      () => HOST_MESSAGES.zh,
    );
    const nullBody = await payloads.organize(null);
    assert.equal(nullBody["ok"], false, "null 请求按空 body 回润色失败");
    const emptyPrompt = await payloads.organize({ prompt: "   ", sessionId: "s" });
    assert.equal(emptyPrompt["ok"], false);
    assert.match(String(emptyPrompt["error"]), /用户要求为空/u);
  });
});

describe("插件级模型与推理强度覆盖", () => {
  const liveAgent = {
    model: {
      current: () => ({ provider: "live", model: "live-m", reasoningEffort: "high" }),
    },
  };
  const liveServices = {
    agents: () => ({ get: () => liveAgent }),
    agentDefaultModel: () => ({
      currentSelection: () => ({ provider: "default", model: "default-m", reasoningEffort: "low" }),
    }),
  };

  it("resolveOrganizeModel：无覆盖走活线；完整覆盖优先；只覆盖强度沿用模型来源", () => {
    const inherited = resolveOrganizeModel(depsOf(liveServices), "s1");
    assert.deepEqual(inherited, {
      status: "resolved",
      model: { provider: "live", model: "live-m", reasoningEffort: "high" },
    });
    const complete = resolveOrganizeModel(
      depsOf({ ...liveServices, ...modelOverrideDeps(" cfg ", " cfg-m ", " high ") }),
      "s1",
    );
    assert.deepEqual(complete, {
      status: "resolved",
      model: { provider: "cfg", model: "cfg-m", reasoningEffort: "high" },
    });
    const noEffort = resolveOrganizeModel(
      depsOf({ ...liveServices, ...modelOverrideDeps("cfg", "cfg-m") }),
      "s1",
    );
    assert.ok(noEffort.status === "resolved");
    assert.equal("reasoningEffort" in noEffort.model, false, "专用模型未填强度时不继承会话强度");
    const effortOnly = resolveOrganizeModel(
      depsOf({ ...liveServices, ...modelOverrideDeps("", "", " low ") }),
      "s1",
    );
    assert.deepEqual(effortOnly, {
      status: "resolved",
      model: { provider: "live", model: "live-m", reasoningEffort: "low" },
    });
  });

  it("resolveOrganizeModel：半配置为 invalid；没有活线/默认模型为 unset", () => {
    const providerOnly = resolveOrganizeModel(depsOf({ ...modelOverrideDeps("cfg", "") }), "s1");
    assert.deepEqual(providerOnly, { status: "invalid" });
    const modelOnly = resolveOrganizeModel(depsOf({ ...modelOverrideDeps("", "cfg-m") }), "s1");
    assert.deepEqual(modelOnly, { status: "invalid" });
    assert.deepEqual(resolveOrganizeModel(depsOf({}), "s1"), { status: "unset" });
  });

  it("model 载荷：完整覆盖不需要默认模型服务；effort 空不写键、半配置报错", () => {
    const full = createRemotePayloads(
      depsOf({ ...modelOverrideDeps("cfg", "cfg-m", "max") }),
      () => HOST_MESSAGES.zh,
    ).model();
    assert.deepEqual(full, { ok: true, provider: "cfg", model: "cfg-m", reasoningEffort: "max" });
    const noEffort = createRemotePayloads(
      depsOf({ ...modelOverrideDeps("cfg", "cfg-m") }),
      () => HOST_MESSAGES.zh,
    ).model();
    assert.deepEqual(noEffort, { ok: true, provider: "cfg", model: "cfg-m" });
    assert.equal("reasoningEffort" in noEffort, false);
    const invalid = createRemotePayloads(
      depsOf({ ...modelOverrideDeps("cfg", "") }),
      () => HOST_MESSAGES.zh,
    ).model();
    assert.equal(invalid["ok"], false);
    assert.equal(invalid["error"], HOST_MESSAGES.zh.invalidModelOverride);
  });

  it("model 载荷：只覆盖强度时沿用默认模型 provider/model", () => {
    const body = createRemotePayloads(
      depsOf({
        ...modelOverrideDeps("", "", " low "),
        ...liveServices,
      }),
      () => HOST_MESSAGES.zh,
    ).model();
    assert.deepEqual(body, {
      ok: true,
      provider: "default",
      model: "default-m",
      reasoningEffort: "low",
    });
  });

  it("organize 载荷：半配置直接报 invalidModelOverride；完整覆盖驱动 llm.stream", async () => {
    const invalidPayloads = createRemotePayloads(
      depsOf({
        ...modelOverrideDeps("cfg", ""),
        llm: () => okStream,
        sessions: () => sessionsReturning({ header: { cwd: "/w" } }),
      }),
      () => HOST_MESSAGES.zh,
    );
    const invalid = await invalidPayloads.organize({ prompt: "x", sessionId: "s1" });
    assert.equal(invalid["ok"], false);
    assert.equal(invalid["error"], HOST_MESSAGES.zh.invalidModelOverride);

    const calls: LlmStreamOptions[] = [];
    const recordingLlm = {
      stream(options: LlmStreamOptions): AsyncIterable<StreamChunk> {
        calls.push(options);
        return okStream.stream();
      },
    } satisfies LlmService;
    const payloads = createRemotePayloads(
      depsOf({
        ...modelOverrideDeps("cfg", "cfg-m", "max"),
        llm: () => recordingLlm,
        sessions: () => sessionsReturning({ header: { cwd: "/w" } }),
      }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.organize({ prompt: "x", sessionId: "s1" });
    assert.equal(body["ok"], true);
    const [firstCall] = calls;
    assert.ok(firstCall);
    assert.equal(firstCall.provider, "cfg");
    assert.equal(firstCall.model, "cfg-m");
    assert.equal(firstCall.reasoningEffort, "max");
  });

  it("apply 的 modelOverride 每次现读 Config 引用，model 与 organize 都使用覆盖值", async () => {
    const env = harness({
      sessions: sessionsWithMessages("/w", []),
      llm: okStream,
    });
    env.configValue.organizeProvider = "cfg";
    env.configValue.organizeModel = "cfg-m";
    env.configValue.organizeReasoningEffort = "max";
    applyTo(env);
    const modelBody = serviceOf(env).model({ sessionId: "s1" });
    assert.deepEqual(modelBody, {
      ok: true,
      provider: "cfg",
      model: "cfg-m",
      reasoningEffort: "max",
    });
    const organized = await serviceOf(env).organize({
      prompt: "整理",
      sessionId: "s1",
      entriesSummary: "",
    });
    assert.equal(organized["ok"], true);
  });
});

describe("apply 装配（settings 页面策略 + Typert Remote 注册）", () => {
  it("settings 就绪：页面策略登记 1 次 + Remote 服务注册（仅 context/model/organize）", () => {
    const env = harness();
    applyTo(env);
    assert.deepEqual(env.injected, [["settings"]], "页面策略经 inject(['settings'])");
    assert.equal(env.configureCalls.length, 1, "configure 恰好一次（重复登记会被宿主抛）");
    assert.deepEqual(env.configureCalls.at(0)?.presentation, { auto: false });
    assert.equal(
      env.configureCalls.at(0)?.owner,
      env.fiber,
      "owner 必须显式是本插件 fiber（缺省是 settings 服务自己的 fiber，传错等于给别人的页面定策略）",
    );
    const raw = env.serviceRegistry[INPUT_POLISH_REMOTE_NAMESPACE];
    assert.ok(raw instanceof InputPolishRemoteService);
    const service = serviceOf(env);
    assert.deepEqual(
      remoteMethods(service)
        .map((marker) => marker.method)
        .toSorted(),
      ["context", "model", "organize"],
      "Remote 只保留 context/model/organize",
    );
    assert.equal(env.disposers.length > 0, true, "apply 必须经 ctx.effect 登记可回收面");
    for (const dispose of env.disposers) {
      dispose();
    }
    // 读取方法随插件生命周期存续：disposer 只回卷 settings 那几项，不注销 Remote 服务。
    assert.equal(serviceOf(env), service, "disposer 不注销 Remote 服务");
  });

  it("同一作用域第二次装配让路：不重复注册、不抛错（market 热挂 + bundle 层双路径）", () => {
    const env = harness();
    applyTo(env);
    const configureAfterFirst = env.configureCalls.length;
    const disposersAfterFirst = env.disposers.length;
    const service = serviceOf(env);
    const warns = captureWarnings("warn", () => {
      applyTo(env);
    });
    assert.equal(warns.length, 1, "让路时大声说明一次");
    assert.match(String(warns[0]), /本次装配让路/u, "文案要点明成因与去处");
    assert.match(String(warns[0]), /\[dsh-input-polish\]/u, "日志前缀已是新包身份");
    assert.equal(env.configureCalls.length, configureAfterFirst, "第二次不该再登记页面策略");
    assert.equal(env.disposers.length, disposersAfterFirst, "第二次不该再挂效应");
    assert.equal(serviceOf(env), service, "在册服务不被覆盖");
  });

  it("ctx 无 get 面 → getService 一律 undefined（缺服务分支），且不抛错", () => {
    const effects: (() => (() => void) | undefined)[] = [];
    const disposers: (() => void)[] = [];
    const ctx: Record<string, unknown> = {
      fiber: { id: "no-get-fiber" },
      effect(factory: () => (() => void) | undefined): void {
        effects.push(factory);
        const dispose = factory();
        if (typeof dispose === "function") {
          disposers.push(dispose);
        }
      },
    };
    ctx["inject"] = (_deps: readonly string[], attach: (child: unknown) => void): void => {
      attach(ctx);
    };
    const warns = captureWarnings("warn", () => {
      apply(
        // type-escape: 这条要的正是「ctx 没有 get 面」的替身，真实 Context 类型上 get 必然存在；不越声明就造不出缺服务分支，而该分支就是本条的被测对象
        ctx as unknown as Parameters<typeof apply>[0],
        configOf({
          organizeTimeoutMs: 120_000,
          maxSnippetBytes: 262_144,
          readConcurrency: 8,
          maxRecentTurns: 8,
          maxRecentTurnsBytes: 32_768,
          maxRecentTurnBytes: 8192,
          organizeProvider: "",
          organizeModel: "",
          organizeReasoningEffort: "",
        }),
      );
    });
    assert.equal(effects.length, 1, "settings 注入回调仍挂上页面策略效应");
    assert.equal(disposers.length, 1, "effect 返回可调用的占位 disposer");
    assert.doesNotThrow(() => {
      disposers.at(0)?.();
    });
    assert.equal(warns.length, 1, "无 get 面取不到 settings：大声警告一次");
    assert.match(String(warns[0]), /settings 服务不可用/u);
  });

  it("settings 缺席：警告一次、Remote 照常注册，取表走守卫假支 → 中文默认且 describe 从不被调用", async () => {
    const env = harness({ settings: undefined });
    const warns = captureWarnings("warn", () => {
      applyTo(env);
    });
    assert.equal(env.configureCalls.length, 0, "没有可 configure 的面 → 页面策略未登记");
    assert.equal(warns.length, 1, "缺席要大声警告一次，且只警告一次");
    assert.match(String(warns[0]), /\[dsh-input-polish\].*settings 服务不可用/u);
    const service = serviceOf(env);
    let out: Record<string, unknown> | undefined;
    const errors = await captureConsole("error", async () => {
      out = await service.context({ sessionId: "s1" });
    });
    assert.ok(out, "服务拿到了回执");
    assert.equal(out["ok"], false, "取表路径的守卫假支不影响回执");
    assert.match(String(out["error"]), /无法确定会话 cwd/u, "读不到 locale → 中文默认");
    assert.doesNotMatch(String(out["error"]), /Cannot determine/u, "不得混进英文文案");
    assert.deepEqual(errors, [], "缺席不得变成每请求一条 error 噪音");
    assert.deepEqual(env.describeCalls, [], "守卫假支：连 describe() 都不该被调用");
  });

  it("settings 形状不符（只有 register，无 describe/configure）：同一条假支的另一成因", async () => {
    const env = harness({ settings: { register: () => ({}) } });
    const warns = captureWarnings("warn", () => {
      applyTo(env);
    });
    assert.equal(env.configureCalls.length, 0, "形状不认 → 不登记页面策略");
    assert.equal(warns.length, 1, "同样只警告一次");
    const service = serviceOf(env);
    let out: Record<string, unknown> | undefined;
    const errors = await captureConsole("error", async () => {
      out = await service.context({ sessionId: "s1" });
    });
    assert.ok(out);
    assert.match(String(out["error"]), /无法确定会话 cwd/u, "取不到 locale → 中文默认");
    assert.deepEqual(errors, [], "形状不符也不该退化成 describe 抛错的 error");
    assert.deepEqual(env.describeCalls, [], "形状不符也不给 describe 机会");
  });

  it("settings.describe() 抛错 → 兜住并大声 error，插件不炸、文案回落中文", async () => {
    const env = harness({ agentDefaultModel: undefined });
    env.describeThrows = new Error("settings service is not ready");
    applyTo(env);
    assert.equal(env.configureCalls.length, 1, "页面策略与 describe 无关，照常登记");
    let out: Record<string, unknown> | undefined;
    const errors = await captureConsole("error", async () => {
      out = serviceOf(env).model({ sessionId: "s1" });
    });
    assert.ok(out);
    assert.match(String(out["error"]), /agentDefaultModel 服务不可用/u, "describe 抛错只影响取表");
    assert.equal(errors.length, 1, "describe 失败必须留下一条大声 error");
    assert.match(errors[0] ?? "", /\[dsh-input-polish\] settings\.describe\(\) 失败/u);
    assert.match(errors[0] ?? "", /settings service is not ready/u);
  });

  it("describe() 抛非 Error 值 → 兜底支路仍收得住（errorText 的 String 支）", async () => {
    const env = harness({ agentDefaultModel: undefined });
    env.describeThrows = "settings exploded";
    applyTo(env);
    let out: Record<string, unknown> | undefined;
    const errors = await captureConsole("error", async () => {
      out = serviceOf(env).model({ sessionId: "s1" });
    });
    assert.ok(out);
    assert.match(String(out["error"]), /agentDefaultModel 服务不可用/u);
    assert.match(errors[0] ?? "", /settings exploded/u);
  });

  it("官方 locale 偏好 en → 回执切英文；改回 zh 后下一个请求即切回（不重启）", async () => {
    const env = harness({ agentDefaultModel: undefined });
    setLocale(env, "en-GB");
    applyTo(env);
    const service = serviceOf(env);
    const english = service.model({ sessionId: "s1" });
    assert.equal(english["ok"], false);
    assert.equal(String(english["error"]), "agentDefaultModel service unavailable");
    assert.doesNotMatch(String(english["error"]), /服务不可用/u, "英文回执不该混进中文");
    setLocale(env, "zh-CN");
    const chinese = service.model({ sessionId: "s1" });
    assert.equal(chinese["ok"], false);
    assert.equal(String(chinese["error"]), "agentDefaultModel 服务不可用");
    assert.equal(env.describeCalls.length >= 2, true, "每个请求都重新 describe 一遍");
  });

  it("locale 命名空间未注册（describe 里没有那一行）→ 中文默认，不抛", async () => {
    const env = harness({ agentDefaultModel: undefined });
    applyTo(env);
    const out = serviceOf(env).model({ sessionId: "s1" });
    assert.equal(out["ok"], false);
    assert.equal(String(out["error"]), "agentDefaultModel 服务不可用");
  });

  it("en 偏好下的润色：发给模型的 system 提示也是英文", async () => {
    const calls: LlmStreamOptions[] = [];
    const recordingLlm = {
      stream(options: LlmStreamOptions): AsyncIterable<StreamChunk> {
        calls.push(options);
        return okStream.stream();
      },
    } satisfies LlmService;
    const env = harness({
      sessions: sessionsWithMessages("/Users/me/w", []),
      fs: fsReturning([]),
      llm: recordingLlm,
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
    });
    setLocale(env, "en-US");
    applyTo(env);
    const out = await serviceOf(env).organize({
      prompt: "整理这段",
      sessionId: "s1",
      entriesSummary: "",
    });
    assert.equal(out["ok"], true);
    const [call] = calls;
    assert.ok(call, "stream 收到一次调用");
    const system = call.system ?? "";
    assert.match(system, /polishing assistant/u, "system 用英文规则正文");
    assert.doesNotMatch(system, /润色/u, "中文规则不该出现");
  });

  it("可选服务形状全不符 → 三个方法各自回缺服务回执", async () => {
    const env = harness({
      sessions: 5,
      fs: { nope: 1 },
      llm: { nope: 1 },
      agentDefaultModel: "not-a-service",
      agents: "not-a-service",
    });
    applyTo(env);
    const service = serviceOf(env);
    const contextBody = await service.context({ sessionId: "s1" });
    assert.equal(contextBody["ok"], false);
    assert.match(String(contextBody["error"]), /fs 服务不可用/u);
    const modelBody = service.model({ sessionId: "s1" });
    assert.equal(modelBody["ok"], false);
    assert.match(String(modelBody["error"]), /agentDefaultModel 服务不可用/u);
    const organizeBody = await service.organize({
      prompt: "x",
      sessionId: "s1",
      entriesSummary: "",
    });
    assert.equal(organizeBody["ok"], false);
    assert.match(String(organizeBody["error"]), /llm 服务不可用/u);
  });

  it("apply：agents 形状不符（无 get）→ 守卫挡回 undefined，润色照常回落默认模型", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "input-polish-agents-"));
    await writeFile(path.join(root, "a.ts"), "export const y = 2", "utf8");
    const env = harness({
      sessions: sessionsWithMessages(root, []),
      fs: realFsService(),
      llm: okStream,
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
      agents: {},
    });
    applyTo(env);
    const service = serviceOf(env);
    const orgOut = await service.organize({
      prompt: "整理",
      sessionId: "s1",
      entriesSummary: "",
    });
    assert.equal(orgOut["ok"], true, "形状不符的 agents 不得让润色失败");
    assert.equal(orgOut["content"], "已整理");
    // 守卫的另一支：形状合格的 agents（这里查不到活 Agent）→ deps 交回服务本身，
    // 润色照常成功并回落默认模型。
    const valid = harness({
      sessions: sessionsWithMessages(root, []),
      fs: realFsService(),
      llm: okStream,
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
      agents: {
        get: () => {
          const NO_AGENT = undefined;
          return NO_AGENT;
        },
      },
    });
    applyTo(valid);
    const validOut = await serviceOf(valid).organize({
      prompt: "整理",
      sessionId: "s1",
      entriesSummary: "",
    });
    assert.equal(validOut["ok"], true);
  });

  it("apply 的 getter 抛错 → 收集异常回执（Error 支）", async () => {
    const env = harness({
      sessions: {
        get: (): SessionLike => {
          throw new Error("sessions-string-error");
        },
      },
    });
    applyTo(env);
    const out = await serviceOf(env).context({ sessionId: "s1" });
    assert.equal(out["ok"], false);
    assert.match(String(out["error"]), /收集异常: sessions-string-error/u);
  });

  it("organize 的 llm getter 抛错 → 润色异常回执", async () => {
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => {
          throw new Error("llm 服务抖动");
        },
        sessions: () => sessionsReturning({ header: { cwd: "/w" } }),
        agentDefaultModel: () => ({ currentSelection: () => ({ provider: "p", model: "m" }) }),
      }),
      () => HOST_MESSAGES.zh,
    );
    const body = await payloads.organize({ prompt: "x", sessionId: "s" });
    assert.equal(body["ok"], false);
    assert.match(String(body["error"]), /润色异常: llm 服务抖动/u);
  });
});

describe("organize 的 M1 用量观测接线", () => {
  const PROVIDER_DOWN = "provider 断了";

  it("真实调用记录路由/effort/上下文统计，回执带本次 observation，日志无敏感正文", async () => {
    const monitor = new UsageMonitor({ now: () => 5000 });
    const usageLlm = {
      async *stream(): AsyncGenerator<StreamChunk> {
        yield {
          type: "usage",
          usage: {
            inputTokens: 800,
            outputTokens: 200,
            cacheReadTokens: 200,
            cacheWriteTokens: 0,
            totalTokens: 1200,
          },
        };
        yield { type: TEXT_DELTA, index: 0, text: "已整理正文" };
        yield FINISH_STOP;
      },
    } satisfies LlmService;
    const recentLine = "user: 历史秘密";
    const summary = "摘要秘密";
    const draft = "草稿秘密";
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => usageLlm,
        sessions: () =>
          sessionsWithMessages("/w", [
            {
              role: "user",
              source: { kind: "user" },
              content: [{ type: "text", text: "历史秘密" }],
            },
          ]),
        agentDefaultModel: () => ({
          currentSelection: () => ({ provider: "p", model: "m", reasoningEffort: "high" }),
        }),
      }),
      () => HOST_MESSAGES.zh,
      monitor,
    );
    const body = await payloads.organize({
      prompt: draft,
      sessionId: "s1",
      entriesSummary: summary,
    });
    assert.deepEqual(Object.keys(body).toSorted(), ["content", "observation", "ok"]);
    assert.equal(body["ok"], true);
    assert.equal(body["content"], "已整理正文");
    const [record] = monitor.records();
    assert.ok(record);
    assert.deepEqual(body["observation"], record, "回执 observation 是本次结算记录的只读投影");
    assert.equal(record.schemaVersion, 2);
    assert.equal(record.callId, 1);
    assert.equal(record.provider, "p");
    assert.equal(record.model, "m");
    assert.equal(record.reasoningEffort, "high");
    assert.equal(record.outcome, "ok");
    assert.equal(record.startedAt, 5000);
    assert.equal(typeof record.firstTextDeltaMs, "number", "正文流首个 delta 的耗时已入日志记录");
    assert.equal(
      Object.hasOwn(record, "firstReasoningDeltaMs"),
      false,
      "未收到 reasoning delta 不虚构该字段",
    );
    assert.deepEqual(record.usage, {
      inputTokens: 800,
      outputTokens: 200,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      totalTokens: 1200,
    });
    assert.deepEqual(record.cacheMetric, {
      status: "available",
      numerator: 200,
      denominator: 1000,
    });
    assert.equal(record.promptTokens, 1000);
    assert.equal(record.includedMessages, 1);
    assert.equal(record.includedBytes, Buffer.byteLength(recentLine, "utf8"));
    assert.equal(record.estimatedTokensHeuristic, Math.ceil(recentLine.length / 4));
    assert.equal(record.omittedMessages, 0);
    assert.equal(record.clippedMessages, 0);
    assert.equal(record.truncated, false);
    assert.equal(record.budgetReason, "content-fit");
    assert.equal(record.hardCapTriggered, false);
    assert.equal(record.anchorTrimmedMessages, 0);
    assert.equal(record.entriesSummaryBytes, Buffer.byteLength(summary, "utf8"));
    assert.equal(record.entriesSummaryTruncated, false);
    const logs = logged();
    assert.equal(logs.length, 1);
    const [entry] = logs;
    assert.ok(entry);
    assert.equal(entry.level, "info");
    assert.equal(entry.text.startsWith(POLISH_USAGE_LOG_PREFIX), true);
    for (const secret of [draft, "历史秘密", summary, "已整理正文", "s1"]) {
      assert.equal(entry.text.includes(secret), false, `日志不得泄漏 ${secret}`);
    }
    const parsed = usageLogPayloads();
    assert.equal(parsed.length, 1);
    assert.deepEqual(parsed, [structuredClone(record)]);
  });

  it("同一 monitor 跨调用共享 callId；空历史统计为 empty，乱序/异常 derive 仍可结算", async () => {
    const written: PolishUsageRecord[] = [];
    const monitor = new UsageMonitor({
      now: () => 100,
      sink: {
        write: (record) => {
          written.push(record);
        },
      },
    });
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => okStream,
        sessions: () => sessionsWithMessages("/w", []),
        agentDefaultModel: () => ({ currentSelection: () => ({ provider: "p", model: "m" }) }),
      }),
      () => HOST_MESSAGES.zh,
      monitor,
    );
    const first = await payloads.organize({ prompt: "一", sessionId: "s1", entriesSummary: "" });
    const second = await payloads.organize({
      prompt: "二",
      sessionId: "s1",
      entriesSummary: "abc",
    });
    assert.equal(first["ok"], true);
    assert.equal(second["ok"], true);
    assert.equal(written.length, 2);
    const [firstRecord, secondRecord] = monitor.records();
    assert.ok(firstRecord && secondRecord);
    assert.deepEqual([firstRecord.callId, secondRecord.callId], [1, 2]);
    assert.equal(firstRecord.includedMessages, 0);
    assert.equal(firstRecord.includedBytes, 0);
    assert.equal(firstRecord.estimatedTokensHeuristic, 0);
    assert.equal(firstRecord.budgetReason, "empty");
    assert.equal(firstRecord.entriesSummaryBytes, 0);
    assert.equal(secondRecord.entriesSummaryBytes, 3);
    assert.equal(secondRecord.budgetReason, "empty");
    const stats = monitor.routeStats("p", "m");
    assert.ok(stats);
    assert.equal(stats.actualCalls, 2);
    assert.equal(stats.successfulCalls, 2);
    assert.equal(stats.unavailableReasons.no_usage, 2);

    const throwingSession = {
      header: { cwd: "/w" },
      deriveMessages: (): never => {
        throw new Error("derive 炸了");
      },
    } satisfies SessionLike;
    const deriveMonitor = new UsageMonitor({ now: () => 1, sink: silentUsageSink });
    const derivePayloads = createRemotePayloads(
      depsOf({
        llm: () => okStream,
        sessions: () => sessionsReturning(throwingSession),
        agentDefaultModel: () => ({ currentSelection: () => ({ provider: "p", model: "m" }) }),
      }),
      () => HOST_MESSAGES.zh,
      deriveMonitor,
    );
    const deriveBody = await derivePayloads.organize({
      prompt: "x",
      sessionId: "s1",
      entriesSummary: "",
    });
    assert.equal(deriveBody["ok"], true);
    assert.equal(deriveBody["content"], "已整理");
    assert.equal(deriveMonitor.records().at(0)?.includedMessages, 0);
    assert.equal(deriveMonitor.records().at(0)?.budgetReason, "empty");
  });

  it("sink 抛错 fail-open：成功与失败回执保持原语义，记录仍汇总", async () => {
    let currentLlm: LlmService = okStream;
    const monitor = new UsageMonitor({
      now: () => 1,
      sink: {
        write: () => {
          throw new Error("sink 崩了");
        },
      },
    });
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => currentLlm,
        sessions: () => sessionsReturning({ header: { cwd: "/w" } }),
        agentDefaultModel: () => ({ currentSelection: () => ({ provider: "p", model: "m" }) }),
      }),
      () => HOST_MESSAGES.zh,
      monitor,
    );
    const okBody = await payloads.organize({ prompt: "x", sessionId: "s", entriesSummary: "" });
    assert.equal(okBody["ok"], true);
    assert.equal(okBody["content"], "已整理");
    currentLlm = {
      async *stream(): AsyncGenerator<StreamChunk> {
        yield {
          type: "usage",
          usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 1, totalTokens: 13 },
        };
        yield { type: TEXT_DELTA, index: 0, text: "半" };
        throw new Error(PROVIDER_DOWN);
      },
    };
    const failedBody = await payloads.organize({ prompt: "x", sessionId: "s", entriesSummary: "" });
    assert.equal(failedBody["ok"], false);
    assert.equal(failedBody["error"], PROVIDER_DOWN);
    const records = monitor.records();
    assert.equal(records.length, 2);
    assert.equal(records.at(0)?.outcome, "ok");
    assert.equal(records.at(1)?.outcome, "stream_threw");
    assert.equal(records.at(1)?.failureCode, "stream_threw");
    assert.equal(records.at(1)?.usage?.cacheReadTokens, 1);
  });

  it("observer begin/settle 抛错 fail-open：成功回执不变、失败仍回原润色错误", async () => {
    const beginThrows: PolishUsageObserver = {
      begin: () => {
        throw new Error("observer begin 崩了");
      },
    };
    const okPayloads = createRemotePayloads(
      depsOf({
        llm: () => okStream,
        sessions: () => sessionsReturning({ header: { cwd: "/w" } }),
        agentDefaultModel: () => ({ currentSelection: () => ({ provider: "p", model: "m" }) }),
      }),
      () => HOST_MESSAGES.zh,
      beginThrows,
    );
    const okBody = await okPayloads.organize({ prompt: "x", sessionId: "s", entriesSummary: "" });
    assert.equal(okBody["ok"], true);
    assert.equal(okBody["content"], "已整理");

    const settleThrows: PolishUsageObserver = {
      begin: () => ({
        settle: () => {
          throw new Error("observer settle 崩了");
        },
      }),
    };
    const failingLlm = {
      async *stream(): AsyncGenerator<StreamChunk> {
        yield { type: TEXT_DELTA, index: 0, text: "x" };
        throw new Error(PROVIDER_DOWN);
      },
    } satisfies LlmService;
    const failingPayloads = createRemotePayloads(
      depsOf({
        llm: () => failingLlm,
        sessions: () => sessionsReturning({ header: { cwd: "/w" } }),
        agentDefaultModel: () => ({ currentSelection: () => ({ provider: "p", model: "m" }) }),
      }),
      () => HOST_MESSAGES.zh,
      settleThrows,
    );
    const failedBody = await failingPayloads.organize({
      prompt: "x",
      sessionId: "s",
      entriesSummary: "",
    });
    assert.equal(failedBody["ok"], false);
    assert.equal(failedBody["error"], PROVIDER_DOWN);
  });
});

function usageMonitorEnv(): Harness {
  return harness({
    sessions: sessionsWithMessages("/w", []),
    llm: okStream,
    agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
  });
}

describe("apply 的进程级用量 monitor", () => {
  it("同一次装配内多次调用共享且 callId 递增；另一次 apply 从 1 开始（非模块级全局）", async () => {
    const envOne = usageMonitorEnv();
    applyTo(envOne);
    const serviceOne = serviceOf(envOne);
    const first = await serviceOne.organize({
      prompt: "一",
      sessionId: "s1",
      entriesSummary: "",
    });
    const second = await serviceOne.organize({
      prompt: "二",
      sessionId: "s1",
      entriesSummary: "",
    });
    assert.equal(first["ok"], true);
    assert.equal(second["ok"], true);

    const envTwo = usageMonitorEnv();
    applyTo(envTwo);
    const third = await serviceOf(envTwo).organize({
      prompt: "三",
      sessionId: "s1",
      entriesSummary: "",
    });
    assert.equal(third["ok"], true);
    const payloads = usageLogPayloads();
    assert.deepEqual(
      payloads.map((entry) => entry["callId"]),
      [1, 2, 1],
      "同装配共享 monitor；跨 apply 不共享模块级全局状态",
    );
    assert.equal(
      payloads.every((entry) => entry["provider"] === "p" && entry["model"] === "m"),
      true,
    );
    assert.equal(
      payloads.every((entry) => entry["outcome"] === "ok"),
      true,
    );
    assert.equal(
      payloads.every((entry) => !Object.hasOwn(entry, "sessionId")),
      true,
    );
  });
});

describe("m2 前缀重排、最近预算与摘要上限接线", () => {
  const zhChat = HOST_MESSAGES.zh;
  const zhMarkers: RecentTurnsMarkers = {
    omitted: zhChat.sysRecentTurnsOmitted,
    truncated: zhChat.sysRecentTurnTruncated,
  };

  it("host 防御裁剪超大 entriesSummary：保整行+固定尾注、无尾部秘密，幂等且 stats 记录真实字节", async () => {
    const written: PolishUsageRecord[] = [];
    const monitor = new UsageMonitor({
      now: () => 1,
      sink: {
        write: (record) => {
          written.push(record);
        },
      },
    });
    const llm = createRecordingLlm();
    const hugeLines = [
      "当前目录: /w",
      ...Array.from(
        { length: 1000 },
        (_item, index) => `📄 file-${String(index).padStart(4, "0")}.ts (1B)   ↳ ${"x".repeat(50)}`,
      ),
      "TAIL_SECRET_绝不进入请求",
    ];
    const huge = hugeLines.join("\n");
    assert.ok(utf8ByteLength(huge) > CONTEXT_SUMMARY_MAX_BYTES);
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => llm,
        sessions: () => sessionsReturning({ header: { cwd: "/w" } }),
        agentDefaultModel: () => ({
          currentSelection: () => ({ provider: "p", model: "m" }),
        }),
      }),
      () => zhChat,
      monitor,
    );
    const body = await payloads.organize({
      prompt: "草稿正文",
      sessionId: "s",
      entriesSummary: huge,
    });
    assert.equal(body["ok"], true);
    const [firstCall] = llm.calls;
    assert.ok(firstCall);
    const userText = textOf(firstCall.messages[0]?.content[0]);
    assert.equal(userText.endsWith(`\n${zhChat.sysDraftHeading}\n草稿正文`), true);
    assert.equal(userText.includes(CONTEXT_SUMMARY_TRUNCATION_NOTE), true);
    assert.equal(userText.includes("TAIL_SECRET"), false, "尾部行被上限截掉");
    assert.equal(
      userText.split(zhChat.sysDataFenceStart).length - 1,
      1,
      "单条 user 只有摘要一圈围栏",
    );
    const clamped = fitContextSummary(hugeLines).text;
    const firstRecord = written.at(0);
    assert.ok(firstRecord);
    assert.equal(firstRecord.entriesSummaryTruncated, true);
    assert.equal(firstRecord.entriesSummaryBytes, utf8ByteLength(clamped));
    assert.ok((firstRecord.entriesSummaryBytes ?? Infinity) <= CONTEXT_SUMMARY_MAX_BYTES);

    const preClamped = fitContextSummary(hugeLines).text;
    const second = await payloads.organize({
      prompt: "第二稿",
      sessionId: "s",
      entriesSummary: preClamped,
    });
    assert.equal(second["ok"], true);
    const secondCall = llm.calls.at(1);
    assert.ok(secondCall);
    const secondText = textOf(secondCall.messages[0]?.content[0]);
    assert.equal(secondText.includes(preClamped), true, "已封顶摘要逐字节保持");
    assert.equal(secondText.split(CONTEXT_SUMMARY_TRUNCATION_NOTE).length - 1, 1, "不二次追加尾注");
    assert.equal(written.at(1)?.entriesSummaryTruncated, true, "host 识别尾注仍标截断");
    assert.equal(written.at(1)?.entriesSummaryBytes, utf8ByteLength(preClamped));
  });

  it("recentTurnsBudget=0：不读历史、不注入最近对话块，回执仍成功且 stats=disabled", async () => {
    let deriveCalls = 0;
    const session: SessionLike = {
      header: { cwd: "/w" },
      deriveMessages: () => {
        deriveCalls += 1;
        return [historyMessage("user", "历史秘密")];
      },
    };
    const written: PolishUsageRecord[] = [];
    const monitor = new UsageMonitor({
      now: () => 1,
      sink: {
        write: (record) => {
          written.push(record);
        },
      },
    });
    const llm = createRecordingLlm();
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => llm,
        sessions: () => sessionsReturning(session),
        recentTurnsBudget: () => ({ maxMessages: 0, maxBytes: 0, maxTurnBytes: 0 }),
        agentDefaultModel: () => ({
          currentSelection: () => ({ provider: "p", model: "m" }),
        }),
      }),
      () => zhChat,
      monitor,
    );
    const body = await payloads.organize({
      prompt: "草稿",
      sessionId: "s",
      entriesSummary: "S",
    });
    assert.equal(body["ok"], true);
    assert.equal(deriveCalls, 0, "关闭最近对话块时不读 deriveMessages");
    const [call] = llm.calls;
    assert.ok(call);
    const userText = textOf(call.messages[0]?.content[0]);
    assert.equal(userText.includes("历史秘密"), false);
    assert.equal(userText.includes("会话最近对话"), false);
    assert.equal(userText.includes("目录结构摘要"), true);
    const record = written.at(0);
    assert.ok(record);
    assert.equal(record.budgetReason, "disabled");
    assert.equal(record.includedMessages, 0);
    assert.equal(record.omittedMessages, 0);
    assert.equal(record.truncated, false);
    assert.equal(record.entriesSummaryBytes, 1);
  });

  it("默认 M 预算端到端：30 条历史只保留有界块，顺序为摘要→最近→标题→草稿", async () => {
    const history = Array.from({ length: 30 }, (_item, index) =>
      historyMessage(index % 2 === 0 ? "user" : "assistant", `历史消息${String(index)}`),
    );
    const written: PolishUsageRecord[] = [];
    const monitor = new UsageMonitor({
      now: () => 1,
      sink: {
        write: (record) => {
          written.push(record);
        },
      },
    });
    const llm = createRecordingLlm();
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => llm,
        sessions: () => sessionsWithMessages("/w", history),
        agentDefaultModel: () => ({
          currentSelection: () => ({ provider: "p", model: "m" }),
        }),
      }),
      () => zhChat,
      monitor,
    );
    const body = await payloads.organize({
      prompt: "草稿CANARY",
      sessionId: "s1",
      entriesSummary: "📄 summary.ts",
    });
    assert.equal(body["ok"], true);
    const [call] = llm.calls;
    assert.ok(call);
    const userText = textOf(call.messages[0]?.content[0]);
    const summaryAt = userText.indexOf("📄 summary.ts");
    const omittedAt = userText.indexOf(zhChat.sysRecentTurnsOmitted);
    const headingAt = userText.indexOf(zhChat.sysDraftHeading);
    const draftAt = userText.indexOf("草稿CANARY");
    assert.ok(
      summaryAt !== -1 && omittedAt > summaryAt && headingAt > omittedAt && draftAt > headingAt,
      "摘要围栏 → 最近对话围栏 → 标题 → 草稿",
    );
    assert.equal(userText.endsWith(`\n${zhChat.sysDraftHeading}\n草稿CANARY`), true);
    assert.equal(userText.includes("历史消息0"), false, "最旧历史默认不再无限进入请求");
    assert.equal(userText.includes("历史消息29"), true, "最新历史保留");
    const record = written.at(0);
    assert.ok(record);
    assert.equal(record.budgetReason, "budget");
    assert.equal(record.truncated, true);
    assert.equal(record.hardCapTriggered, false);
    assert.equal(record.clippedMessages, 0);
    assert.equal(record.anchorTrimmedMessages, 0);
    assert.ok((record.includedMessages ?? 99) <= 8);
    assert.equal(record.omittedMessages, 30 - (record.includedMessages ?? 0));
    assert.ok((record.includedBytes ?? Infinity) <= 32_768);
    assert.ok((record.estimatedTokensHeuristic ?? 0) > 0);
    assert.ok(
      (record.estimatedTokensHeuristic ?? Infinity) <= Math.ceil((record.includedBytes ?? 0) / 4),
      "UTF-16 长度估算不超过按字节估算上界",
    );
    assert.equal(userText.includes("条已省略"), false, "固定标注不含动态计数");
  });

  it("锚点跨度病态经 organize 结算为 hard-cap：anchorTrimmed/hardCap 统计透传到记录", async () => {
    const clampedBudget = { maxMessages: 2, maxBytes: 1, maxTurnBytes: 1 };
    const maxTurnBytes = minimumRecentTurnBytes(zhMarkers);
    const maxBytes = minimumRecentTurnsBlockBytes(maxTurnBytes, zhMarkers);
    const history = [
      historyMessage("user", "u".repeat(maxTurnBytes - utf8ByteLength("user: "))),
      historyMessage("assistant", "a".repeat(maxTurnBytes - utf8ByteLength("assistant: "))),
      historyMessage("assistant", "b".repeat(maxTurnBytes - utf8ByteLength("assistant: "))),
    ];
    const written: PolishUsageRecord[] = [];
    const monitor = new UsageMonitor({
      now: () => 1,
      sink: {
        write: (record) => {
          written.push(record);
        },
      },
    });
    const llm = createRecordingLlm();
    const payloads = createRemotePayloads(
      depsOf({
        llm: () => llm,
        sessions: () => sessionsWithMessages("/w", history),
        recentTurnsBudget: () => clampedBudget,
        agentDefaultModel: () => ({
          currentSelection: () => ({ provider: "p", model: "m" }),
        }),
      }),
      () => zhChat,
      monitor,
    );
    const body = await payloads.organize({
      prompt: "draft",
      sessionId: "s1",
      entriesSummary: "",
    });
    assert.equal(body["ok"], true);
    const [call] = llm.calls;
    assert.ok(call);
    const userText = textOf(call.messages[0]?.content[0]);
    assert.equal(userText.includes(zhChat.sysRecentTurnsOmitted), true);
    assert.equal(
      userText.includes(`assistant: ${"a".repeat(20)}`),
      false,
      "中间 assistant 被硬上限删除",
    );
    assert.equal(
      userText.includes(`assistant: ${"b".repeat(20)}`),
      true,
      "最后 assistant 锚点保留",
    );
    const record = written.at(0);
    assert.ok(record);
    assert.equal(record.budgetReason, "hard-cap");
    assert.equal(record.hardCapTriggered, true);
    assert.equal(record.anchorTrimmedMessages, 1);
    assert.equal(record.omittedMessages, 1);
    assert.equal(record.includedMessages, 2);
    assert.equal(record.includedBytes, maxBytes);
    assert.ok((record.includedBytes ?? Infinity) <= maxBytes);
  });
});

describe("apply 现读 recentTurnsBudget Config", () => {
  it("maxRecentTurns=0 关闭最近对话块：user 消息只剩草稿，日志记录 budgetReason=disabled", async () => {
    const calls: LlmStreamOptions[] = [];
    const llm = {
      stream(options: LlmStreamOptions): AsyncIterable<StreamChunk> {
        calls.push(options);
        return okStream.stream();
      },
    } satisfies LlmService;
    const env = harness({
      sessions: sessionsWithMessages("/w", [
        { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "历史秘密" }] },
      ]),
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
    });
    env.configValue.maxRecentTurns = 0;
    applyTo(env);
    const body = await serviceOf(env).organize({
      prompt: "draft",
      sessionId: "s1",
      entriesSummary: "",
    });
    assert.equal(body["ok"], true);
    const [call] = calls;
    assert.ok(call);
    const userText = textOf(call.messages[0]?.content[0]);
    assert.equal(userText, "draft", "摘要空 + 最近对话关闭 → 直接返回草稿");
    const payloads = usageLogPayloads();
    assert.equal(payloads.length, 1);
    assert.equal(payloads.at(0)?.["budgetReason"], "disabled");
    assert.equal(payloads.at(0)?.["includedMessages"], 0);
  });
});
