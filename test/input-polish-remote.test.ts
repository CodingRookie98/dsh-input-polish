// 输入框润色读取方法（官方 Typert Remote）的直测：descriptor 与宿主标记对质、边界码器、
// 命名空间缺口时的报错内容，以及三个方法的位置传参。真实链路在 test/client.test.ts。
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { remoteMethods } from "@deepseek-ai/dsh-typert-protocol";
import type { InvocationDescriptor, TypertCodec } from "@deepseek-ai/dsh-typert-protocol";

import {
  createRemotePayloads,
  InputPolishRemoteService,
  INPUT_POLISH_REMOTE_NAMESPACE,
  installInputPolishRemote,
} from "../host.ts";
import type { LlmService, RouteDeps } from "../host.ts";
import { createInputPolishReader, INPUT_POLISH_DESCRIPTORS } from "../src/remote.ts";
import { HOST_MESSAGES } from "../src/host-messages.ts";

const PACKAGE_NAME = "dsh-input-polish";
const SERVICE_KEY = `remote.${INPUT_POLISH_REMOTE_NAMESPACE}`;

function depsOf(partial: Partial<RouteDeps> = {}): RouteDeps {
  return {
    limits: () => ({
      organizeTimeoutMs: 1000,
      maxSnippetBytes: 1024,
      readConcurrency: 1,
    }),
    ...partial,
  };
}

function scopeOf(deps: RouteDeps = depsOf()): {
  deps: RouteDeps;
  messagesOf: () => typeof HOST_MESSAGES.zh;
  limitsOf: () => {
    organizeTimeoutMs: number;
    maxSnippetBytes: number;
    readConcurrency: number;
  };
} {
  return {
    deps,
    messagesOf: () => HOST_MESSAGES.zh,
    limitsOf: () => ({
      organizeTimeoutMs: 1000,
      maxSnippetBytes: 1024,
      readConcurrency: 1,
    }),
  };
}

function noService(): undefined {
  // 缺服务（与真实 ctx.get 未提供时同形）
}

function descriptorOf(method: string): InvocationDescriptor {
  const found = INPUT_POLISH_DESCRIPTORS.find((descriptor) => descriptor.method === method);
  assert.ok(found !== undefined, `${method} 必须有 descriptor`);
  return found;
}

function strictOf(method: string): TypertCodec & { mode: "strict" } {
  const [parameter] = descriptorOf(method).parameters;
  assert.ok(parameter !== undefined, `${method} 必须有业务参数`);
  if (parameter.codec.mode !== "strict") {
    throw new Error(`${method} 的码器不是 strict`);
  }
  return parameter.codec;
}

describe("输入框润色读取方法（官方 Typert Remote）", () => {
  it("三条 descriptor 与宿主标记逐项对质（仅 context/model/organize）", () => {
    const expected = ["context", "model", "organize"];
    assert.equal(INPUT_POLISH_REMOTE_NAMESPACE, "inputPolish");
    const service = new InputPolishRemoteService(new Context(), scopeOf());
    const markers = remoteMethods(service)
      .map((marker) => marker.method)
      .toSorted();
    assert.deepEqual(
      INPUT_POLISH_DESCRIPTORS.map((descriptor) => descriptor.method).toSorted(),
      expected,
    );
    assert.deepEqual(markers, expected, "Remote 只暴露 context/model/organize");
    for (const descriptor of INPUT_POLISH_DESCRIPTORS) {
      assert.equal(
        descriptor.id,
        `${PACKAGE_NAME}#${INPUT_POLISH_REMOTE_NAMESPACE}/${descriptor.method}`,
      );
      assert.equal(descriptor.service, INPUT_POLISH_REMOTE_NAMESPACE);
      assert.equal(descriptor.namespace, INPUT_POLISH_REMOTE_NAMESPACE);
      assert.equal(descriptor.invocation.kind, "direct");
      assert.equal(descriptor.result.mode, "src-json");
      assert.equal(descriptor.parameters.length, 1, "三个方法都收一个 request 参数");
      assert.equal(descriptor.parameters[0]?.wire, "request");
    }
  });

  it("边界码器只收声明的字符串字段，且丢掉未声明字段（无 roleText）", () => {
    const session = strictOf("context");
    assert.deepEqual(session.create().parse({ sessionId: "s1", extra: 1 }), { sessionId: "s1" });
    for (const bad of [null, [], {}, { sessionId: 42 }]) {
      assert.throws(() => session.create().parse(bad), /string sessionId/u);
    }
    assert.equal(strictOf("model"), session, "context 与 model 共用一枚码器");

    const organize = strictOf("organize");
    assert.deepEqual(
      organize.create().parse({
        sessionId: "s1",
        prompt: "p",
        entriesSummary: "e",
        roleText: "r",
        extra: true,
      }),
      { sessionId: "s1", prompt: "p", entriesSummary: "e" },
      "未声明的旧字段 roleText/extra 一律丢弃",
    );
    assert.deepEqual(
      organize.create().parse({ sessionId: "s1", prompt: "p", entriesSummary: "e" }),
      { sessionId: "s1", prompt: "p", entriesSummary: "e" },
    );
    for (const bad of [
      null,
      { sessionId: "s1" },
      { sessionId: "s1", prompt: "p" },
      { sessionId: "s1", prompt: "p", entriesSummary: 1 },
    ]) {
      assert.throws(() => organize.create().parse(bad), /organize request/u);
    }
  });

  it("没有 remote 服务或它没有挂载口 → undefined", () => {
    assert.equal(createInputPolishReader({}), undefined);
    assert.equal(createInputPolishReader({ get: () => null }), undefined);
    assert.equal(createInputPolishReader({ get: () => ({ $mount: 42 }) }), undefined);
  });

  it("三个方法只挂一次命名空间，并把参数按位置传下去", async () => {
    const calls: { method: string; args: unknown[] }[] = [];
    const namespace = {
      context: async (request: unknown) => {
        calls.push({ method: "context", args: [request] });
        return { ok: true, value: { ok: true, cwd: "/w" } };
      },
      model: async (request: unknown) => {
        calls.push({ method: "model", args: [request] });
        return { ok: true, value: { provider: "p", model: "m" } };
      },
      organize: async (request: unknown) => {
        calls.push({ method: "organize", args: [request] });
        return { ok: true, value: { content: "c" } };
      },
    };
    let mounts = 0;
    const ctx = {
      get: (name: string, _strict?: boolean): unknown => {
        if (name === "remote") {
          return {
            $mount: async (): Promise<void> => {
              mounts += 1;
            },
          };
        }
        return name === SERVICE_KEY ? namespace : undefined;
      },
    };
    const reader = createInputPolishReader(ctx);
    assert.ok(reader !== undefined);
    assert.deepEqual(await reader.context("s1"), { ok: true, cwd: "/w" });
    assert.deepEqual(await reader.model("s1"), { provider: "p", model: "m" });
    assert.deepEqual(await reader.organize({ sessionId: "s1", prompt: "p", entriesSummary: "e" }), {
      content: "c",
    });
    assert.equal(mounts, 1, "三次调用共用同一次 $mount");
    assert.deepEqual(calls, [
      { method: "context", args: [{ sessionId: "s1" }] },
      { method: "model", args: [{ sessionId: "s1" }] },
      { method: "organize", args: [{ sessionId: "s1", prompt: "p", entriesSummary: "e" }] },
    ]);
  });

  it("命名空间缺席或任一方法不像函数 → 点名读不到的键", async () => {
    const broken: unknown[] = [undefined, null, "not-a-namespace", {}, { context: 42 }];
    const full = {
      context: async (): Promise<unknown> => ({ ok: true, value: {} }),
      model: async (): Promise<unknown> => ({ ok: true, value: {} }),
      organize: async (): Promise<unknown> => ({ ok: true, value: {} }),
    };
    for (const key of Object.keys(full)) {
      broken.push({ ...full, [key]: 42 });
    }
    const readers = broken.map((candidate) => {
      const reader = createInputPolishReader({
        get: (name: string): unknown =>
          name === "remote" ? { $mount: () => Promise.resolve() } : candidate,
      });
      assert.ok(reader !== undefined);
      return reader;
    });
    await Promise.all(
      readers.map((reader) => assert.rejects(reader.context("s1"), /remote\.inputPolish 未提供/u)),
    );
  });

  it("失败结果折成带 code 与 message 的 Error", async () => {
    const reader = createInputPolishReader({
      get: (name: string): unknown =>
        name === "remote"
          ? { $mount: () => Promise.resolve() }
          : {
              context: async () => ({
                ok: false,
                error: { code: "unavailable", message: "gateway down" },
              }),
              model: async () => ({ ok: true, value: {} }),
              organize: async () => ({ ok: true, value: {} }),
            },
    });
    assert.ok(reader !== undefined);
    await assert.rejects(reader.context("s1"), /unavailable: gateway down/u);
  });

  it("应答不是 RemoteResult → 报形状不对，而不是解构时抛无关的 TypeError", async () => {
    const shapes: unknown[] = [undefined, { value: 1 }, { ok: "yes", value: 1 }];
    await Promise.all(
      shapes.map(async (shape) => {
        const reader = createInputPolishReader({
          get: (name: string): unknown =>
            name === "remote"
              ? { $mount: () => Promise.resolve() }
              : {
                  context: async () => shape,
                  model: async () => ({ ok: true, value: {} }),
                  organize: async () => ({ ok: true, value: {} }),
                },
        });
        assert.ok(reader !== undefined);
        await assert.rejects(reader.context("s1"), /不是 RemoteResult：缺少布尔字段 ok/u);
      }),
    );
  });

  it("error 分支缺 code 或 message → 点名缺的是哪一段", async () => {
    const broken: unknown[] = [{ ok: false }, { ok: false, error: { code: "x" } }];
    await Promise.all(
      broken.map(async (shape) => {
        const reader = createInputPolishReader({
          get: (name: string): unknown =>
            name === "remote"
              ? { $mount: () => Promise.resolve() }
              : {
                  context: async () => shape,
                  model: async () => ({ ok: true, value: {} }),
                  organize: async () => ({ ok: true, value: {} }),
                },
        });
        assert.ok(reader !== undefined);
        await assert.rejects(reader.context("s1"), /error 分支缺 code\/message/u);
      }),
    );
  });

  it("被拒的挂载不留在缓存里：下一次读重新挂载并取到值", async () => {
    let mounts = 0;
    const namespace = {
      context: async () => ({ ok: true, value: { ok: true } }),
      model: async () => ({ ok: true, value: {} }),
      organize: async () => ({ ok: true, value: {} }),
    };
    const reader = createInputPolishReader({
      get: (name: string): unknown => {
        if (name === "remote") {
          return {
            $mount: async (): Promise<void> => {
              mounts += 1;
              if (mounts === 1) {
                throw new Error("mount failed");
              }
            },
          };
        }
        return name === SERVICE_KEY ? namespace : undefined;
      },
    });
    assert.ok(reader !== undefined);
    await assert.rejects(reader.context("s1"), /mount failed/u);
    assert.equal(mounts, 1, "第一次读尝试过一次挂载");
    assert.deepEqual(await reader.context("s1"), { ok: true }, "第二次读取到了值");
    assert.equal(mounts, 2, "被拒的挂载没有留在缓存里");
  });

  it("并发读共用一枚失败的挂载：只挂一次、两个调用方都拿到原错，下一次读重新挂载", async () => {
    let mounts = 0;
    let fail: ((error: Error) => void) | undefined;
    const namespace = {
      context: async () => ({ ok: true, value: { ok: true } }),
      model: async () => ({ ok: true, value: {} }),
      organize: async () => ({ ok: true, value: {} }),
    };
    const reader = createInputPolishReader({
      get: (name: string): unknown => {
        if (name === "remote") {
          return {
            $mount: (): Promise<void> => {
              mounts += 1;
              if (mounts > 1) {
                return Promise.resolve();
              }
              // 用 withResolvers 而不是 new Promise：promise(avoid-new) 禁手写执行器，
              // 而这里本来就不需要执行器——只要一枚由用例外部决定何时拒绝的挂起。
              const gate = Promise.withResolvers<undefined>();
              fail = (error: Error): void => {
                gate.reject(error);
              };
              return gate.promise;
            },
          };
        }
        return name === SERVICE_KEY ? namespace : undefined;
      },
    });
    assert.ok(reader !== undefined);
    const first = reader.context("s1");
    const second = reader.model("s1");
    assert.ok(fail !== undefined, "两次读应当都挂到同一个在途挂载上");
    fail(new Error("mount failed"));
    await Promise.all([
      assert.rejects(first, /mount failed/u),
      assert.rejects(second, /mount failed/u),
    ]);
    assert.equal(mounts, 1, "同一枚在途挂载被两次读共用");
    assert.deepEqual(await reader.context("s1"), { ok: true }, "缓存已清，下一次读重新挂载");
    assert.equal(mounts, 2);
  });

  it("ok 分支缺 value 键 → 报形状不对，而不是把 undefined 当结果传下去", async () => {
    const reader = createInputPolishReader({
      get: (name: string): unknown =>
        name === "remote"
          ? { $mount: () => Promise.resolve() }
          : {
              context: async () => ({ ok: true }),
              model: async () => ({ ok: true, value: {} }),
              organize: async () => ({ ok: true, value: {} }),
            },
    });
    assert.ok(reader !== undefined);
    await assert.rejects(reader.context("s1"), /ok 分支缺 value 字段/u);
  });

  it("查 remote 面时显式传 strict=false，与查命名空间的做法一致", async () => {
    const seen: (boolean | undefined)[] = [];
    const reader = createInputPolishReader({
      get: (name: string, strict?: boolean): unknown => {
        seen.push(strict);
        if (name === "remote") {
          return { $mount: () => Promise.resolve() };
        }
        return name === SERVICE_KEY
          ? {
              context: async () => ({ ok: true, value: {} }),
              model: async () => ({ ok: true, value: {} }),
              organize: async () => ({ ok: true, value: {} }),
            }
          : undefined;
      },
    });
    assert.ok(reader !== undefined);
    assert.deepEqual(seen, [false], "两次读都用同一个做法：显式传 false");
    await reader.context("s1");
    assert.deepEqual(seen, [false, false], "查命名空间这次同样传 false");
  });

  it("反射接口读到一半抛错 → 只少掉读取方法，不把异常抛给输入框", () => {
    assert.equal(
      createInputPolishReader({
        get: (): unknown => {
          throw new Error("reflect unavailable");
        },
      }),
      undefined,
    );
  });

  it("宿主上下文没有注册口 → 只少掉读取方法，不抛错", () => {
    assert.equal(installInputPolishRemote({} as never, scopeOf() as never), false);
  });

  it("服务方法直接调用：上下文、模型与润色", async () => {
    const service = new InputPolishRemoteService(
      new Context(),
      scopeOf(
        depsOf({
          fs: noService,
          llm: noService,
          sessions: noService,
          agentDefaultModel: () => ({ currentSelection: () => ({ provider: "p", model: "m" }) }),
        }),
      ),
    );
    const contextBody = await service.context({ sessionId: "s1" });
    assert.equal(contextBody["ok"], false);
    assert.deepEqual(service.model({ sessionId: "s1" }), { ok: true, provider: "p", model: "m" });
    const organized = await service.organize(null as never);
    assert.equal(organized["ok"], false);
  });

  it("坏形状请求与缺省 limits 走同一条读取方法", async () => {
    const llm = {
      async *stream() {
        yield { type: "finish", reason: { kind: "stop" } } as const;
      },
    } satisfies LlmService;
    const service = new InputPolishRemoteService(
      new Context(),
      scopeOf(
        depsOf({
          llm: () => llm,
          sessions: () => ({
            get: () => ({ header: { cwd: "/tmp" }, deriveMessages: () => [] }),
          }),
          agentDefaultModel: noService,
        }),
      ),
    );
    const contextBody = await service.context(null as never);
    assert.equal(contextBody["ok"], false, "非对象请求按无会话处理");
    const organized = await service.organize(null as never);
    assert.equal(organized["ok"], false, "空 body 交回润色失败，而不是抛穿");

    let working: unknown = {};
    const payloads = createRemotePayloads(
      {
        fs: () =>
          ({
            resolve: async () => ({ targetKey: "/tmp", displayPath: "/tmp" }),
            contains: () => true,
            listDir: async () => [],
            readText: async () => "",
          }) as never,
        sessions: () => ({ get: () => ({ header: { cwd: "/tmp" } }) }),
        workingDirectory: () => working as never,
      },
      () => HOST_MESSAGES.zh,
    );
    const collected = await payloads.context("s1");
    assert.equal(collected["ok"], true, "缺省 limits 走 DEFAULT_LIMITS");
    assert.equal(collected["cwd"], "/tmp", "服务没有 get：回落 header.cwd");
    working = { get: () => "/live" };
    const live = await payloads.context("s1");
    assert.equal(live["cwd"], "/live", "活目录压过创建期快照");
  });
});
