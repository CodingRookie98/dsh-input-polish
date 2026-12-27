// src/remote.ts —— 输入框润色的 Remote 消费侧（官方 Typert Remote）。
//
// descriptor 手写（来源模式要求）、参数走 strict 形状校验，结果走 src-json；宿主侧按
// 方法签名推参数名。`remote` 是可选服务：没有它时输入框润色拿不到读面（reader 为
// undefined）。
import type {
  InvocationDescriptor,
  RemoteResult,
  TypertCodec,
} from "@deepseek-ai/dsh-typert-protocol";
import {
  isRecord,
  parseOrThrow,
  remoteMounterOf,
  remoteServiceKey,
} from "@jayyuen66/dsh-plugin-shared/client";
import type { RemoteHost, RemoteMounter } from "@jayyuen66/dsh-plugin-shared/client";
import { z } from "zod";

/** Typert Remote 命名空间（client 半只用这一枚）。
 *
 *  宿主半的注册键在 host.ts 的 `INPUT_POLISH_REMOTE_NAMESPACE`——两半各自打包、client 包
 *  不能 import host.ts，所以这一枚字面量必然有两份。两边取值必须一致：写岔了的表现是
 *  网关挂上的是 A、报错文案说的是 B，而没有任何运行期信号。 */
export const INPUT_POLISH_NAMESPACE = "inputPolish";
const INPUT_POLISH_SERVICE_KEY = remoteServiceKey(INPUT_POLISH_NAMESPACE);
const PACKAGE_NAME = "dsh-input-polish";

/** strict codec 的统一出口：失败交给 zod 的 `prettifyError`，读到的是一份带字段路径的说明。 */
const SESSION_MESSAGE = "session request requires a string sessionId";
const SESSION_SCHEMA = z.object(
  { sessionId: z.string({ error: SESSION_MESSAGE }) },
  { error: SESSION_MESSAGE },
);

const ORGANIZE_MESSAGE = "organize request requires string sessionId, prompt and entriesSummary";
const ORGANIZE_SCHEMA = z.object(
  {
    sessionId: z.string({ error: ORGANIZE_MESSAGE }),
    prompt: z.string({ error: ORGANIZE_MESSAGE }),
    entriesSummary: z.string({ error: ORGANIZE_MESSAGE }),
  },
  { error: ORGANIZE_MESSAGE },
);

const SESSION_CODEC: TypertCodec<{ sessionId: string }> = {
  mode: "strict",
  typeSymbol: `${PACKAGE_NAME}#session-request`,
  create: () => ({
    parse(value: unknown): { sessionId: string } {
      return parseOrThrow(SESSION_SCHEMA, value, z.prettifyError);
    },
  }),
};

const ORGANIZE_CODEC: TypertCodec<{
  sessionId: string;
  prompt: string;
  entriesSummary: string;
}> = {
  mode: "strict",
  typeSymbol: `${PACKAGE_NAME}#organize-request`,
  create: () => ({
    parse(value: unknown): {
      sessionId: string;
      prompt: string;
      entriesSummary: string;
    } {
      return parseOrThrow(ORGANIZE_SCHEMA, value, z.prettifyError);
    },
  }),
};

export const INPUT_POLISH_DESCRIPTORS: readonly InvocationDescriptor[] = [
  {
    id: `${PACKAGE_NAME}#${INPUT_POLISH_NAMESPACE}/context`,
    service: INPUT_POLISH_NAMESPACE,
    namespace: INPUT_POLISH_NAMESPACE,
    method: "context",
    invocation: { kind: "direct" },
    parameters: [{ name: "request", wire: "request", source: "json", codec: SESSION_CODEC }],
    result: { mode: "src-json" },
  },
  {
    id: `${PACKAGE_NAME}#${INPUT_POLISH_NAMESPACE}/model`,
    service: INPUT_POLISH_NAMESPACE,
    namespace: INPUT_POLISH_NAMESPACE,
    method: "model",
    invocation: { kind: "direct" },
    parameters: [{ name: "request", wire: "request", source: "json", codec: SESSION_CODEC }],
    result: { mode: "src-json" },
  },
  {
    id: `${PACKAGE_NAME}#${INPUT_POLISH_NAMESPACE}/organize`,
    service: INPUT_POLISH_NAMESPACE,
    namespace: INPUT_POLISH_NAMESPACE,
    method: "organize",
    invocation: { kind: "direct" },
    parameters: [{ name: "request", wire: "request", source: "json", codec: ORGANIZE_CODEC }],
    result: { mode: "src-json" },
  },
];

export interface InputPolishOrganizeArgs {
  sessionId: string;
  prompt: string;
  entriesSummary: string;
}

export interface InputPolishReader {
  context: (sessionId: string) => Promise<unknown>;
  model: (sessionId: string) => Promise<unknown>;
  organize: (args: InputPolishOrganizeArgs) => Promise<unknown>;
}

// RemoteHost / remoteMounterOf（shared 的 isRemoteMounter）由 shared `./client` 收编——
// 七份逐字副本的正主。

interface InputPolishNamespace {
  context: (request: { sessionId: string }) => Promise<RemoteResult<unknown>>;
  model: (request: { sessionId: string }) => Promise<RemoteResult<unknown>>;
  organize: (request: InputPolishOrganizeArgs) => Promise<RemoteResult<unknown>>;
}

const isNamespace = (value: unknown): value is InputPolishNamespace =>
  isRecord(value) &&
  typeof value["context"] === "function" &&
  typeof value["model"] === "function" &&
  typeof value["organize"] === "function";

const unwrap = (raw: unknown): unknown => {
  // 先验形状再读字段：这一层跨的是进程/版本边界，应答由宿主侧协议栈组装，
  // 形状不对时要报「形状不对」，而不是在解构 undefined 时抛一个与成因无关的 TypeError。
  // 参数按 unknown 收：声明里的 RemoteResult 只是期望，运行时拿到的东西不归它保证。
  if (!isRecord(raw) || typeof raw["ok"] !== "boolean") {
    throw new TypeError("Typert Remote 应答不是 RemoteResult：缺少布尔字段 ok");
  }
  if (!raw["ok"]) {
    const { error } = raw;
    if (
      !isRecord(error) ||
      typeof error["code"] !== "string" ||
      typeof error["message"] !== "string"
    ) {
      throw new TypeError("Typert Remote 应答的 error 分支缺 code/message");
    }
    // 宿主给的 message 是面向用户的句子，前面挂上协议码便于对照网关日志；不要把它吞掉。
    throw new Error(`${error["code"]}: ${error["message"]}`);
  }
  // 成功分支同样要验键：`ok: true` 与「带 value」是两件事，协议栈换版本或某条方法
  // 声明成 void 时，`raw["value"]` 会读到 undefined，而调用方拿到的是一份「成功但空」
  // 的结果——它会在下游解构时才炸，错因指向读取方而不是应答形状。
  if (!("value" in raw)) {
    throw new TypeError("Typert Remote 应答的 ok 分支缺 value 字段");
  }
  return raw["value"];
};

function buildReader(ctx: RemoteHost, remote: RemoteMounter): InputPolishReader {
  let mounted: Promise<unknown> | undefined;
  const namespaceOf = async (): Promise<InputPolishNamespace> => {
    // 被拒的挂载不留在缓存里：$mount 失败一次（宿主还没起远端栈、descriptor 与当前协议版
    // 不兼容）之后每一次读都该重试，否则整个页面生命周期内永久显示「读不到」，
    // 而看起来像是数据那栏没挂上——和真实原因没有关系。
    //
    // 无条件清空即可：这一行是同步赋值，清缓存又发生在同一个 promise 的 catch 里，
    // 因此「清掉别人刚建好的挂载」这一刻在时序上不存在（并发等待者共享同一枚在途
    // promise，它们的 catch 都在同一次微任务排空里跑，其间没有别处会再赋值）。
    // 实测：一枚失败的挂载被两个并发读共用时 $mount 只调一次、两个调用方都拿到原错，
    // 下一次读重新挂载（.probe 回执 T1 mounts=1 / T2 mounts=2）。
    mounted ??= remote.$mount({ package: PACKAGE_NAME, descriptors: INPUT_POLISH_DESCRIPTORS });
    try {
      await mounted;
    } catch (error) {
      mounted = undefined;
      throw error;
    }
    const namespace = ctx.get?.(INPUT_POLISH_SERVICE_KEY, false);
    if (!isNamespace(namespace)) {
      throw new Error(`${INPUT_POLISH_SERVICE_KEY} 未提供：宿主网关没有挂上这枚命名空间`);
    }
    return namespace;
  };
  const call = async <Value>(
    invoke: (namespace: InputPolishNamespace) => Promise<RemoteResult<Value>>,
  ): Promise<unknown> => {
    const namespace = await namespaceOf();
    return unwrap(await invoke(namespace));
  };
  return {
    context: async (sessionId) => call((namespace) => namespace.context({ sessionId })),
    model: async (sessionId) => call((namespace) => namespace.model({ sessionId })),
    organize: async (args) => call((namespace) => namespace.organize(args)),
  };
}

/** 造读取器；当前部署没有远程通道时 undefined（输入框润色拿不到读面）。
 *
 *  `get` 这两处的做法和 buildReader 里查命名空间时保持一致，都显式传 `strict = false`：
 *  不传时 cordis 默认只返回「提供者 fiber 当前 active」的实现，而读取器可能在 fiber
 *  就绪前就挂上——那时读取方法会拿到 undefined 并显示「读不到」，看起来是插件没装。
 *  `get` 本身也可能抛（宿主版本演进之后，反射接口可能不再接受 bool），接住它只是为了把
 *  这一栏降级成「读不到」，不让整个输入框跟着炸。 */
export function createInputPolishReader(ctx: RemoteHost): InputPolishReader | undefined {
  // 单出口满足 consistent-return：取不到可挂载的 remote 面就保持 undefined。
  const remote = remoteMounterOf(ctx, false);
  return remote === undefined ? undefined : buildReader(ctx, remote);
}
