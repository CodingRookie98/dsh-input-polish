// src/model-catalog.ts —— 设置卡的模型目录读取与纯函数整形。
//
// DSH 的 `models.catalog()` 返回 provider 分组、模型与推理强度；本文件只做运行时
// 形状收窄，把可选值整理成设置卡直接可用的一维选项。remote 是可选服务：没有它、
// 目录不可用或调用失败时设置卡仍可把模型恢复为「跟随会话」，只是不能列出新模型。
import { errorText, isRecord, remoteServiceKey } from "@jayyuen66/dsh-plugin-shared/client";

export interface ModelEffortOption {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface ModelCatalogOption {
  /** `provider\0model` 组合键；设置表单里作为 SelectField 的唯一 value。 */
  readonly key: string;
  readonly provider: string;
  readonly model: string;
  /** 设置卡显示的 `Provider · Model` 标签。 */
  readonly label: string;
  readonly efforts: readonly ModelEffortOption[];
}

export interface ModelCatalogState {
  readonly status: "ready" | "error";
  readonly options: readonly ModelCatalogOption[];
  /** 部分 provider 目录读取失败但仍有可用模型时为 true。 */
  readonly partial?: boolean;
  readonly error?: string;
}

/** 只依赖 `ctx.get(remoteServiceKey("models"), false)` 的结构面：不新增客户端包依赖。
 *
 * 远端命名空间是独立的 Cordis 服务 `remote:<namespace>`，必须按服务名直接反射读取；
 * 先取 `remote` 再点 `.models` 会被 Cordis 的未注入属性访问检查拒绝
 * （cannot get property "remote:models" without inject），真实页面里目录永远加载失败。 */
export interface ModelCatalogHost {
  readonly get: (name: string, strict?: boolean) => unknown;
}

interface RemoteCatalogFace {
  readonly catalog: () => Promise<unknown>;
}

interface CatalogGroup {
  readonly provider: string;
  readonly groupName: string;
  readonly models: readonly unknown[];
}

/** 组合 provider 与 model；NUL 不会出现在模型标识里，解析只按首个 NUL 切分。 */
export function modelSelectionKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`;
}

export function parseModelSelectionKey(key: string): {
  readonly provider: string;
  readonly model: string;
} {
  const index = key.indexOf("\u0000");
  if (index === -1) {
    return { provider: "", model: "" };
  }
  return { provider: key.slice(0, index), model: key.slice(index + 1) };
}

function isRemoteCatalogFace(value: unknown): value is RemoteCatalogFace {
  return isRecord(value) && typeof value["catalog"] === "function";
}

function effortOptionOf(raw: unknown): ModelEffortOption | undefined {
  let result: ModelEffortOption | undefined;
  if (isRecord(raw)) {
    const { id, name, description } = raw;
    if (typeof id === "string" && id !== "" && typeof name === "string") {
      result = {
        id,
        name: name === "" ? id : name,
        ...(typeof description === "string" && description !== "" ? { description } : {}),
      };
    }
  }
  return result;
}

function effortsOf(rawReasoning: unknown): ModelEffortOption[] {
  const result: ModelEffortOption[] = [];
  const seen = new Set<string>();
  if (isRecord(rawReasoning) && Array.isArray(rawReasoning["efforts"])) {
    for (const rawEffort of rawReasoning["efforts"]) {
      const effort = effortOptionOf(rawEffort);
      if (effort !== undefined && !seen.has(effort.id)) {
        seen.add(effort.id);
        result.push(effort);
      }
    }
  }
  return result;
}

function catalogGroupOf(raw: unknown): CatalogGroup | undefined {
  let result: CatalogGroup | undefined;
  if (isRecord(raw)) {
    const { id, name, models } = raw;
    if (typeof id === "string" && id !== "" && Array.isArray(models)) {
      result = {
        provider: id,
        groupName: typeof name === "string" && name !== "" ? name : id,
        models,
      };
    }
  }
  return result;
}

function catalogModelOf(
  rawModel: unknown,
  group: CatalogGroup,
  seen: Set<string>,
): ModelCatalogOption | undefined {
  let result: ModelCatalogOption | undefined;
  if (isRecord(rawModel)) {
    const { id, name, reasoning } = rawModel;
    if (typeof id === "string" && id !== "") {
      const key = modelSelectionKey(group.provider, id);
      if (!seen.has(key)) {
        seen.add(key);
        const modelName = typeof name === "string" && name !== "" ? name : id;
        result = {
          key,
          provider: group.provider,
          model: id,
          label: `${group.groupName} · ${modelName}`,
          efforts: effortsOf(reasoning),
        };
      }
    }
  }
  return result;
}

function optionsOfGroup(group: CatalogGroup, seen: Set<string>): ModelCatalogOption[] {
  const result: ModelCatalogOption[] = [];
  for (const rawModel of group.models) {
    const option = catalogModelOf(rawModel, group, seen);
    if (option !== undefined) {
      result.push(option);
    }
  }
  return result;
}

interface CatalogValue {
  readonly options: ModelCatalogOption[];
  readonly failureCount: number;
}

/** 模型目录形状 → 选项与失败 provider 计数；坏分组/坏模型跳过，重复 provider/model 只保留第一条。 */
function catalogValueOf(value: unknown): CatalogValue | undefined {
  let result: CatalogValue | undefined;
  if (isRecord(value) && Array.isArray(value["groups"])) {
    const seen = new Set<string>();
    const options = value["groups"].flatMap((rawGroup) => {
      const group = catalogGroupOf(rawGroup);
      return group === undefined ? [] : optionsOfGroup(group, seen);
    });
    const { failures } = value;
    result = { options, failureCount: Array.isArray(failures) ? failures.length : 0 };
  }
  return result;
}

function remoteErrorOf(raw: unknown): string {
  let message = "";
  if (isRecord(raw)) {
    const { error } = raw;
    if (isRecord(error)) {
      const { message: detail } = error;
      if (typeof detail === "string") {
        message = detail;
      }
    }
  }
  return message === "" ? "model catalog unavailable" : message;
}

export type ModelCatalogParseResult =
  | {
      readonly ok: true;
      readonly options: readonly ModelCatalogOption[];
      readonly partial: boolean;
    }
  | { readonly ok: false; readonly error: string };

/** `RemoteResult<ModelCatalog>` → 选项或错误文本（纯函数便于单测）。 */
export function parseModelCatalogResponse(raw: unknown): ModelCatalogParseResult {
  if (!isRecord(raw) || raw["ok"] !== true) {
    return { ok: false, error: remoteErrorOf(raw) };
  }
  const { value } = raw;
  const catalog = catalogValueOf(value);
  if (catalog === undefined) {
    return { ok: false, error: "model catalog malformed" };
  }
  if (catalog.options.length === 0 && catalog.failureCount > 0) {
    return { ok: false, error: "model catalog providers unavailable" };
  }
  return { ok: true, options: catalog.options, partial: catalog.failureCount > 0 };
}

/** 经反射面的 `remote:models` 服务调用 `catalog()` 读取目录；失败返回 error 状态，不抛给组件树。 */
export async function loadModelCatalog(host: ModelCatalogHost): Promise<ModelCatalogState> {
  let models: unknown;
  try {
    models = host.get(remoteServiceKey("models"), false);
  } catch (error: unknown) {
    return { status: "error", options: [], error: errorText(error) };
  }
  if (!isRemoteCatalogFace(models)) {
    return { status: "error", options: [], error: "models catalog unavailable" };
  }
  try {
    const raw: unknown = await models.catalog();
    const parsed = parseModelCatalogResponse(raw);
    return parsed.ok
      ? { status: "ready", options: parsed.options, ...(parsed.partial ? { partial: true } : {}) }
      : { status: "error", options: [], error: parsed.error };
  } catch (error: unknown) {
    return { status: "error", options: [], error: errorText(error) };
  }
}

/** 选中专用模型时只列该模型的强度；未选专用模型时列出目录中出现的全部强度供单独覆盖。 */
export function effortOptionsFor(
  options: readonly ModelCatalogOption[],
  provider: string,
  model: string,
): readonly ModelEffortOption[] {
  if (provider !== "" && model !== "") {
    return (
      options.find((option) => option.provider === provider && option.model === model)?.efforts ??
      []
    );
  }
  const merged: ModelEffortOption[] = [];
  const seen = new Set<string>();
  for (const option of options) {
    for (const effort of option.efforts) {
      if (!seen.has(effort.id)) {
        seen.add(effort.id);
        merged.push(effort);
      }
    }
  }
  return merged;
}
