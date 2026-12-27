// @vitest-environment happy-dom
// src/client-entry.ts 契约测试（真实 React 19 + happy-dom 渲染，不写假 React）。
//
// 分层（与上游同款）：
//   · 纯函数（formatContextSummary / parseContextResponse / parseOrganizeResponse）直调断言；
//   · 组件走 apply(ctx) 装配出来的真实 slot 组件树挂载，按 DOM 断言；
//   · 读取方法经官方 Typert Remote 的 mock 命名空间回传测试替身数据（fetch 只是替身传输）；
//   · 配置快照用官方 ConfigForm 形状的假实现驱动最小 timeout 投影。
//
// 本包只保留「一键润色」：只注册一个 dock 控件、无模板/角色菜单；设置卡只管理
// 插件级模型/推理强度覆盖。占位提示只提润色；润色成功写回、失败/超时/草稿变化不写回。
import { afterAll, afterEach, beforeEach, describe, it, vi } from "vitest";
import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import path from "node:path";
import React, { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import {
  BUNDLE_PKG,
  apply as clientApply,
  formatContextSummary,
  formatObservationMs,
  inject as clientInject,
  observationTextOf,
  organizeStore,
  parseContextResponse,
  parseOrganizeResponse,
  setInputPolishReader,
} from "../src/client-entry.ts";
import type { OrganizeSnapshot } from "../src/client-entry.ts";
import { UI_MESSAGES } from "../src/ui-messages.ts";
import type { Translate } from "../src/ui-messages.ts";
import {
  MAX_TIMER_MS,
  organizeFetchTimeoutMs,
  rawOrganizeTimeoutMsOf,
} from "../src/client-timeouts.ts";
import { CARD_STYLES } from "../src/client-styles.ts";
import type { ConfigForm, ConfigFormSnapshot } from "@deepseek-ai/dsh-client-ui-settings/client";
import { SettingsCard, settingsStore } from "../src/settings-card.ts";
import type { SettingsCardProps, SettingsSnapshot } from "../src/settings-card.ts";
import {
  effortOptionsFor,
  loadModelCatalog,
  modelSelectionKey,
  parseModelCatalogResponse,
  parseModelSelectionKey,
} from "../src/model-catalog.ts";
import type { ModelCatalogOption, ModelCatalogState } from "../src/model-catalog.ts";
import {
  CONTEXT_SUMMARY_MAX_BYTES,
  CONTEXT_SUMMARY_TRUNCATION_NOTE,
  fitContextSummary,
  utf8ByteLength,
} from "../src/context-budget.ts";

/** 官方快照类型（六位全必选）。测试替身与全部 fixture 都用它，不再是本包自抄的四位形状。 */
type FormSnapshot = ConfigFormSnapshot<Record<string, unknown>>;

function snap(over: Partial<FormSnapshot> = {}): FormSnapshot {
  return {
    status: "ready",
    value: {},
    base: {},
    user: {},
    revision: 3,
    writable: true,
    ...over,
  };
}

/** 本包目录（happy-dom 换掉了全局 URL，故一律用 node:path 拼）。 */
const PKG_DIR = path.join(import.meta.dirname, "..");

/** shared 供应行的固定 id：与 cordis.patch.yml 的 - id: dsh-plugin-shared 同一位。 */
const SHARED_SUPPLIER_ID = "dsh-plugin-shared";

// ── 双语测试助手（官方 locale 的 {name} 插值语义）─────────────────────────

/** 官方 locale 的 {name} 插值（宿主同语义）：测试里自己实现，不引宿主内部实现。 */
function fillTemplate(template: string, params: Record<string, unknown>): string {
  return template.replaceAll(/\{(?<key>\w+)\}/gu, (_all: string, key: string) => {
    const value = params[key];
    if (typeof value === "number") {
      return String(value);
    }
    return typeof value === "string" ? value : "";
  });
}

/** 模板里的 {占位符} 名字清单（不具名捕获组，避开 dot-notation 与 TS4111 的相互要求）。 */
function placeholders(template: string): Set<string> {
  return new Set(template.split(/[{}]/u).filter((piece) => /^\w+$/u.test(piece)));
}

/** 记录每次 t() 的 key 与 params，用例尾统一比对占位符集合。 */
const tCalls: { key: string; params: Record<string, unknown> }[] = [];

function localeText(
  dict: Record<string, string>,
  key: string,
  params: Record<string, unknown>,
): string {
  tCalls.push({ key, params });
  return fillTemplate(dict[key] ?? key, params);
}

const zhTable: Record<string, string> = { ...UI_MESSAGES.zh };
const enTable: Record<string, string> = { ...UI_MESSAGES.en };

/** 中文 translator：既有断言里的中文串因此与字典完全一致。 */
const tZh: Translate = (key, params) => localeText(zhTable, key, params ?? {});

/** 英文 translator：与 tZh 同一条渲染路径，只是换字典。 */
const tEn: Translate = (key, params) => localeText(enTable, key, params ?? {});

// ── fetch 桩（官方 Remote 命名空间替身的传输层）──────────────────────────────

interface FetchRoute {
  ok?: boolean;
  status?: number;
  body?: unknown;
  throwOn?: "abort" | "network" | "http";
}

interface FetchInit {
  method?: string;
  headers?: Headers;
  body?: string;
  signal?: AbortSignal;
}

interface FetchCall {
  url: string;
  init: FetchInit;
}

const fetchCalls: FetchCall[] = [];

/** 测试替身传输的端点（生产走 Typert Remote，不经浏览器 fetch）。 */
const CONTEXT_URL = "/_dsh/input-polish/context";
const MODEL_URL = "/_dsh/input-polish/model";
const ORGANIZE_URL = "/_dsh/input-polish/organize";

const SLOT_INPUT_RIGHT = "conversation.input.right";
const SLOT_INPUT_PLACEHOLDER = "conversation.input.placeholder";
const SLOT_BUNDLE_CONFIG = "plugins.bundle.config";

/** 本包 NS / dock 注册项 id / cordis.patch.yml 裸条目 id / 包名同为新包名。 */
const ENTRY_ID = "dsh-input-polish";
const FIELD_ORGANIZE_BTN = "dpi-organize-btn";
const MODEL_FAST = "model-fast";
const MODEL_FAST_LABEL = "Provider A · Fast model";
const MODEL_PRO_LABEL = "Provider B · Pro model";
const CATALOG_UNAVAILABLE = "model catalog unavailable";

const DEFAULT_CATALOG = {
  default: { provider: "prov-a", model: MODEL_FAST },
  routableProviders: ["prov-a", "prov-b"],
  failures: [],
  groups: [
    {
      id: "prov-a",
      name: "Provider A",
      models: [
        {
          id: MODEL_FAST,
          name: "Fast model",
          reasoning: {
            defaultEffort: "low",
            efforts: [
              { id: "low", name: "Low" },
              { id: "high", name: "High" },
            ],
          },
        },
        { id: "model-plain", name: "Plain model" },
      ],
    },
    {
      id: "prov-b",
      name: "Provider B",
      models: [
        {
          id: "model-pro",
          name: "Pro model",
          reasoning: {
            efforts: [
              { id: "low", name: "Low" },
              { id: "medium", name: "Medium" },
            ],
          },
        },
      ],
    },
  ],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fetchInitOf(value: unknown): FetchInit {
  const rec = isRecord(value) ? value : {};
  const { method, headers, body, signal } = rec;
  return {
    ...(typeof method === "string" ? { method } : {}),
    ...(headers instanceof Headers ? { headers } : {}),
    ...(typeof body === "string" ? { body } : {}),
    ...(signal instanceof AbortSignal ? { signal } : {}),
  };
}

type Router = (url: string, init: FetchInit) => FetchRoute | Promise<FetchRoute>;

function stubFetch(router: Router): void {
  fetchCalls.length = 0;
  vi.stubGlobal(
    "fetch",
    async (
      url: unknown,
      init: unknown,
    ): Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> => {
      const urlText = String(url);
      fetchCalls.push({ url: urlText, init: fetchInitOf(init) });
      const route = await router(urlText, fetchInitOf(init));
      if (route.throwOn === "abort") {
        const error = new Error("The operation was aborted");
        error.name = "AbortError";
        throw error;
      }
      if (route.throwOn === "network") {
        throw new Error("carrier down");
      }
      if (route.throwOn === "http") {
        return { ok: false, status: 500, json: async () => ({}) };
      }
      return {
        ok: route.ok ?? true,
        status: route.status ?? 200,
        json: async () => route.body,
      };
    },
  );
}

/** 润色三端点的默认成功路由。 */
function stubOrganizeOk(orgBody?: unknown): void {
  const resultBody = orgBody ?? { ok: true, content: "整理后的要求" };
  stubFetch((url) => {
    if (url.startsWith(CONTEXT_URL)) {
      return {
        body: {
          ok: true,
          csrf: "tok-ctx",
          cwd: "/w",
          truncated: false,
          entries: [
            { name: "sub", isDir: true, sizeBytes: 0 },
            { name: "a.ts", isDir: false, sizeBytes: 2048, snippet: "export const a" },
            { name: "b.md", isDir: false, sizeBytes: 9 },
          ],
        },
      };
    }
    if (url.startsWith(MODEL_URL)) {
      return { body: { ok: true, csrf: "tok-model", provider: "p", model: "m" } };
    }
    return { body: resultBody };
  });
}

/** 让出一个宏任务边界：fetch/then 链（纯微任务）全部落地后再断言。 */
async function flush(): Promise<void> {
  await act(async () => {
    const gate = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => {
      gate.resolve(undefined);
    }, 0);
    await gate.promise;
    clearTimeout(timer);
  });
}

// ── 配置表单假实现（官方 ConfigForm 五成员全必选）───────────────────────────

interface FakeScope extends ConfigForm<Record<string, unknown>> {
  /** 绊线：ConfigForm 面里没有 dispose，表单归 provider 长活。 */
  dispose: () => never;
  /** 测试侧写入并广播（模拟 host 回读后的快照变化）。 */
  commit: (next: FormSnapshot) => void;
  mutateCalls: MutateCall[];
  mutateHandler: (ops: unknown, expectedRevision?: number) => Promise<boolean>;
}

interface MutateCall {
  readonly ops: unknown;
  readonly expectedRevision: number | undefined;
}

function singleFieldOf(value: unknown): string | undefined {
  let result: string | undefined;
  if (Array.isArray(value) && value.length === 1) {
    for (const field of value) {
      if (typeof field === "string") {
        result = field;
      }
    }
  }
  return result;
}

function applySingleOp(next: Record<string, unknown>, raw: unknown): void {
  if (isRecord(raw)) {
    const { path: opPath, op: kind } = raw;
    const field = singleFieldOf(opPath);
    if (field !== undefined) {
      if (kind === "set") {
        next[field] = raw["value"];
      } else if (kind === "unset") {
        Reflect.deleteProperty(next, field);
      }
    }
  }
}

function applyOps(value: Record<string, unknown>, ops: unknown): Record<string, unknown> {
  const next = { ...value };
  if (Array.isArray(ops)) {
    for (const op of ops) {
      applySingleOp(next, op);
    }
  }
  return next;
}

async function rejectSettingsWrite(): Promise<boolean> {
  throw new Error("润色只读取超时配置，不应写入设置表单");
}

function makeScope(initial: FormSnapshot): FakeScope {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const commit = (next: FormSnapshot): void => {
    snapshot = next;
    for (const listener of listeners) {
      listener();
    }
  };
  const scope: FakeScope = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: rejectSettingsWrite,
    unset: rejectSettingsWrite,
    mutate: (ops, expectedRevision) => {
      scope.mutateCalls.push({ ops, expectedRevision });
      return scope.mutateHandler(ops, expectedRevision);
    },
    mutateCalls: [],
    mutateHandler: async (ops) => {
      const current = isRecord(snapshot.value) ? snapshot.value : {};
      commit({
        ...snapshot,
        status: "ready",
        value: applyOps(current, ops),
        revision: (snapshot.revision ?? 0) + 1,
        writable: true,
      });
      return true;
    },
    commit,
    dispose: (): never => {
      throw new Error("configForms.get() 交回的是 provider 持有的共享表单，不得 dispose");
    },
  };
  return scope;
}

// ── client ctx 假实现（slots / configForms / remote / effect / locale）──────

interface SlotReg {
  name: string;
  id?: string;
  key?: string;
  order?: number;
  label?: string | (() => string);
  locale?: string;
  inject?: () => Record<string, unknown>;
  select?: (owner: Record<string, unknown>) => unknown;
  component: unknown;
}

interface MockCtx {
  registers: SlotReg[];
  slotFactories: Map<string, () => (() => void) | undefined>;
  disposers: (() => void)[];
  scope: FakeScope;
  formEntryIds: string[];
  localeCalls: { ns: Parameters<LocaleSeat["register"]>[0]; dicts: LocaleDictArg }[];
  effect: (factory: () => (() => void) | undefined, label?: string) => void;
  slots: {
    inject: (slot: string, factory: () => (() => void) | undefined) => void;
    register: (desc: SlotReg, view: unknown) => () => void;
  };
  configForms: { get: (entryId: string) => FakeScope };
  get: (name: string, strict?: boolean) => unknown;
  locale: LocaleSeat;
}

type ApplyCtx = Parameters<typeof clientApply>[0];
type LocaleDictArg = Parameters<ApplyCtx["locale"]["register"]>[1];
type LocaleSeat = ApplyCtx["locale"];

const liveCtxs: MockCtx[] = [];

function drainDisposers(ctx: MockCtx): void {
  const pending = [...ctx.disposers];
  ctx.disposers.length = 0;
  for (const dispose of pending) {
    dispose();
  }
}

// ── 读取替身（官方 Typert Remote 命名空间形状）────────────────────────────────

type Reader = NonNullable<Parameters<typeof setInputPolishReader>[0]>;

async function fetchGet(url: string): Promise<unknown> {
  const response = await fetch(url);
  return response.json();
}

async function fetchPost(url: string, body: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.json();
}

function fetchReader(): Reader {
  return {
    context: async (sessionId: string) =>
      fetchGet(`${CONTEXT_URL}?sessionId=${encodeURIComponent(sessionId)}`),
    model: async (sessionId: string) =>
      fetchGet(`${MODEL_URL}?sessionId=${encodeURIComponent(sessionId)}`),
    organize: async (args) => fetchPost(ORGANIZE_URL, args),
  };
}

async function wrapRemote(pending: Promise<unknown>): Promise<unknown> {
  return { ok: true, value: await pending };
}

function remoteNamespace(): Record<string, unknown> {
  const reader = fetchReader();
  return {
    context: async (request: { sessionId: string }) =>
      wrapRemote(reader.context(request.sessionId)),
    model: async (request: { sessionId: string }) => wrapRemote(reader.model(request.sessionId)),
    organize: async (request: Parameters<Reader["organize"]>[0]) =>
      wrapRemote(reader.organize(request)),
  };
}

function makeCtx(
  snapshot: FormSnapshot = snap(),
  translator: Translate = tZh,
  options: { remote?: "ok" | "missing"; catalog?: "ok" | "missing" } = {},
): MockCtx {
  const scope = makeScope(snapshot);
  const registers: SlotReg[] = [];
  const ctx: MockCtx = {
    registers,
    slotFactories: new Map(),
    disposers: [],
    scope,
    formEntryIds: [],
    localeCalls: [],
    effect(factory) {
      const dispose = factory();
      if (typeof dispose === "function") {
        ctx.disposers.push(dispose);
      }
    },
    slots: {
      inject(slot, factory) {
        ctx.slotFactories.set(slot, factory);
      },
      register(desc, view) {
        registers.push({ ...desc, component: view });
        return () => {
          const idx = registers.findIndex(
            (item) => item.name === desc.name && item.component === view,
          );
          if (idx !== -1) {
            registers.splice(idx, 1);
          }
        };
      },
    },
    configForms: {
      get(entryId) {
        ctx.formEntryIds.push(entryId);
        return scope;
      },
    },
    get(name) {
      if (name === "remote") {
        return options.remote === "missing"
          ? undefined
          : { $mount: async (): Promise<undefined> => undefined };
      }
      if (name === "remote:models") {
        return options.remote === "missing" || options.catalog === "missing"
          ? undefined
          : { catalog: async () => ({ ok: true, value: DEFAULT_CATALOG }) };
      }
      return name === "remote:inputPolish" ? remoteNamespace() : undefined;
    },
    locale: {
      register(ns, dicts) {
        ctx.localeCalls.push({ ns, dicts });
        return () => {
          void 0;
        };
      },
      bind: () => translator,
    },
  };
  liveCtxs.push(ctx);
  return ctx;
}

// ── store / useCard 适配 ─────────────────────────────────────────────────────

interface SnapshotView {
  readonly organizeTimeoutMs: number | undefined;
}

function isOrganizeSnapshot(value: unknown): value is SnapshotView {
  if (!isRecord(value)) {
    return false;
  }
  const timeout = value["organizeTimeoutMs"];
  return timeout === undefined || typeof timeout === "number";
}

interface StoreView {
  getSnapshot: () => unknown;
  subscribe: (listener: () => void) => () => void;
}

function isStoreView(value: unknown): value is StoreView {
  return (
    isRecord(value) &&
    typeof value["getSnapshot"] === "function" &&
    typeof value["subscribe"] === "function"
  );
}

type TestUseCard = <TResult>(selector: (snap: OrganizeSnapshot) => TResult) => TResult;

/** 框架侧 hooks.card → useCard 的等价适配器：直连真 store 的 getSnapshot。 */
function useCardOf(store: StoreView): TestUseCard {
  return function useCard<TResult>(selector: (snap: OrganizeSnapshot) => TResult): TResult {
    const view = useSyncExternalStore(store.subscribe, () => {
      const snapshot = store.getSnapshot();
      assert.ok(isOrganizeSnapshot(snapshot), "store 快照形状合法");
      return snapshot;
    });
    return selector(view);
  };
}

let dockKit: { t: Translate; useCard: TestUseCard } | null = null;

function isSettingsSnapshot(value: unknown): value is SettingsSnapshot {
  return (
    isRecord(value) &&
    typeof value["status"] === "string" &&
    typeof value["writable"] === "boolean" &&
    (value["revision"] === undefined || typeof value["revision"] === "number") &&
    typeof value["organizeProvider"] === "string" &&
    typeof value["organizeModel"] === "string" &&
    typeof value["organizeReasoningEffort"] === "string"
  );
}

type TestUseSettingsCard = <TResult>(selector: (snap: SettingsSnapshot) => TResult) => TResult;

function useSettingsCardOf(store: StoreView): TestUseSettingsCard {
  return function useCard<TResult>(selector: (snap: SettingsSnapshot) => TResult): TResult {
    const view = useSyncExternalStore(store.subscribe, () => {
      const snapshot = store.getSnapshot();
      assert.ok(isSettingsSnapshot(snapshot), "settings store 快照形状合法");
      return snapshot;
    });
    return selector(view);
  };
}

let cardKit: Omit<SettingsCardProps, "view"> | null = null;

function cardProps(over: Partial<SettingsCardProps> = {}): SettingsCardProps {
  assert.ok(cardKit, "cardProps 需先 mountAll");
  return { ...cardKit, ...over };
}

/** 装配并取出唯一一个 dock 按钮组件（只注册一个润色控件）。 */
function mountAll(
  snapshot?: FormSnapshot,
  translator: Translate = tZh,
  options: { remote?: "ok" | "missing"; catalog?: "ok" | "missing" } = {},
): {
  ctx: MockCtx;
  organize: React.ComponentType<Record<string, unknown>>;
  card: React.ComponentType<Record<string, unknown>>;
} {
  const ctx = makeCtx(snapshot, translator, options);
  // type-escape: 用例的 MockCtx 只实现客户端真调用到的成员，装不成真实 Context；整体收窄是结构替身唯一能交进 apply 的方式。
  clientApply(ctx as unknown as Parameters<typeof clientApply>[0]);
  ctx.slotFactories.get(SLOT_INPUT_RIGHT)?.();
  ctx.slotFactories.get(SLOT_INPUT_PLACEHOLDER)?.();
  ctx.slotFactories.get(SLOT_BUNDLE_CONFIG)?.();
  const dockRegs = ctx.registers.filter((reg) => reg.name === SLOT_INPUT_RIGHT);
  assert.equal(dockRegs.length, 1, "只注册一个润色按钮");
  const [dockReg] = dockRegs;
  assert.ok(dockReg, "润色注册项存在");
  assert.equal(dockReg.id, ENTRY_ID, "dock id = NS");
  assert.equal(dockReg.order, 99, "dock order 固定");
  assert.equal(dockReg.locale, ENTRY_ID, "dock 注册声明 locale 命名空间");
  assert.ok(typeof dockReg.label === "function", "label 是 thunk");
  assert.equal(dockReg.label(), translator("dockOrganizeEntry"), "label 走逐语言字典");
  const dockInjected = dockReg.inject?.() as { hooks: { card: unknown } } | undefined;
  assert.ok(dockInjected !== undefined, "dock 注册带 inject 工厂");
  const cardStore = dockInjected.hooks.card;
  assert.ok(isStoreView(cardStore), "dock inject 的 hooks.card 是最小 store");
  const placeholderReg = ctx.registers.find((reg) => reg.name === SLOT_INPUT_PLACEHOLDER);
  assert.ok(placeholderReg, "输入框占位提示已注册");
  assert.equal(placeholderReg.select?.({ sessionId: "s1" }), true, "占位选择器恒接管");
  const placeholderInjected = placeholderReg.inject?.() as { t: Translate } | undefined;
  assert.ok(placeholderInjected, "占位注册带 t");
  const placeholderView = placeholderReg.component as (props: {
    matched: boolean;
    t: Translate;
  }) => string;
  assert.equal(
    placeholderView({ matched: true, t: placeholderInjected.t }),
    translator("inputPlaceholder"),
    "占位文案走字典",
  );
  dockKit = {
    t: translator,
    // oxlint-disable-next-line react/rules-of-hooks -- 组件树外的测试驱动
    useCard: useCardOf(cardStore),
  };
  const configReg = ctx.registers.find((reg) => reg.name === SLOT_BUNDLE_CONFIG);
  assert.ok(configReg, "设置卡已注册到 plugins.bundle.config");
  assert.equal(configReg.key, ENTRY_ID, "设置卡 key = 包名");
  const configInjected = configReg.inject?.() as
    | {
        t: Translate;
        hooks: { card: unknown };
        mutate: SettingsCardProps["mutate"];
        loadCatalog: SettingsCardProps["loadCatalog"];
      }
    | undefined;
  assert.ok(configInjected !== undefined, "设置卡注册带 inject 工厂");
  assert.ok(isStoreView(configInjected.hooks.card), "设置卡 inject 的 hooks.card 是 store");
  cardKit = {
    t: configInjected.t,
    // oxlint-disable-next-line react/rules-of-hooks -- 组件树外的测试驱动
    useCard: useSettingsCardOf(configInjected.hooks.card),
    mutate: configInjected.mutate,
    loadCatalog: configInjected.loadCatalog,
  };
  return {
    ctx,
    organize: dockReg.component as React.ComponentType<Record<string, unknown>>,
    card: configReg.component as React.ComponentType<Record<string, unknown>>,
  };
}

// ── DOM 挂载工具 ────────────────────────────────────────────────────────────

let root: Root | null = null;
let container: HTMLDivElement;

/** 写回输入框的文本记录（inputActions.setDraft 的调用参数；beforeEach 清空）。 */
const writes: string[] = [];

async function unmount(): Promise<void> {
  await act(async () => {
    root?.unmount();
  });
  root = null;
}

async function mount(ui: React.ReactElement): Promise<void> {
  if (root !== null) {
    await unmount();
  }
  await act(async () => {
    root = createRoot(container);
    root.render(ui);
  });
}

async function rerender(ui: React.ReactElement): Promise<void> {
  await act(async () => {
    root?.render(ui);
  });
}

function text(): string {
  return container.textContent;
}

function byField(field: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-field="${field}"]`);
}

function stateOf(field: string): string | undefined {
  const node = byField(field);
  return node?.dataset["state"];
}

function textOf(node: Element | null): string {
  return node?.textContent ?? "";
}

function allButtons(): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>("button")];
}

function buttonByField(field: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(`button[data-field="${field}"]`);
}

async function press(target: HTMLElement | null): Promise<void> {
  assert.ok(target, "按钮存在");
  await act(async () => {
    target.click();
  });
  await flush();
}

function reactPropsOf(node: Element): Record<string, unknown> {
  // type-escape: __reactProps$ 是 React 19 挂在 DOM 节点上的自有属性，Element 类型没有索引签名。
  const holder = node as unknown as Record<string, unknown>;
  const key = Object.keys(holder).find((name) => name.startsWith("__reactProps$"));
  assert.ok(key !== undefined, "取到 React props 键");
  const props = holder[key];
  assert.ok(isRecord(props), "React props 是对象");
  return props;
}

type DomHandler = (event?: unknown) => void;

function handlerOf(node: Element, name: string): DomHandler {
  const handler = reactPropsOf(node)[name];
  assert.equal(typeof handler, "function", `${name} 必须是函数`);
  return handler as DomHandler;
}

function jsonRecordOf(source: string | undefined): Record<string, unknown> {
  const parsed: unknown = JSON.parse(source ?? "{}");
  assert.ok(isRecord(parsed), "请求体是 JSON 对象");
  return parsed;
}

async function clickViaProps(node: HTMLElement | null): Promise<void> {
  assert.ok(node, "按钮存在");
  await act(async () => {
    handlerOf(node, "onClick")();
  });
  await flush();
}

/** DOM 夹具与全局复位。 */
function domFixtureSetup(): void {
  container = document.createElement("div");
  document.body.append(container);
  writes.length = 0;
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    value: true,
    configurable: true,
    writable: true,
  });
  fetchCalls.length = 0;
}

async function domFixtureTeardown(): Promise<void> {
  try {
    await unmount();
    container.remove();
    const lingering = [...liveCtxs];
    liveCtxs.length = 0;
    for (const ctx of lingering) {
      drainDisposers(ctx);
    }
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    setInputPolishReader(undefined);
  }
}

// ── 润色按钮的输入框状态 / props 替身 ───────────────────────────────────────

interface InputView {
  readonly draft: string | undefined;
  readonly draftRev: number;
  readonly phase: "plain" | "adjudicating" | "claimed" | "submitting" | "sending";
}

interface InputActionsFace {
  setDraft: (text: string) => void;
}

function inputView(
  state: Partial<InputView> = {},
): (selector: (view: InputView) => unknown) => unknown {
  return (selector) => selector({ draft: "原始草稿", draftRev: 0, phase: "plain", ...state });
}

interface KitOverrides {
  useInput?: ((selector: (view: InputView) => unknown) => unknown) | undefined;
  inputActions?: InputActionsFace | undefined;
  sessionId?: string | undefined;
}

function kitProps(over: KitOverrides = {}): Record<string, unknown> {
  assert.ok(dockKit, "kitProps 需先 mountAll");
  return {
    ...dockKit,
    sessionId: "s1",
    useInput: inputView(),
    inputActions: {
      setDraft: (value: string): void => {
        writes.push(value);
      },
    },
    ...over,
  };
}

/** 卸载后才落地的响应：seq 已在清理 effect 里递增 → 成功/失败两条分支都静默丢弃。 */
async function expectStaleDiscarded(orgBody: unknown): Promise<void> {
  const gate = Promise.withResolvers<undefined>();
  stubFetch(async (url) => {
    if (url.startsWith(ORGANIZE_URL)) {
      await gate.promise;
      return { body: orgBody };
    }
    return { body: { ok: true, csrf: "t", cwd: "/w", entries: [], provider: "p", model: "m" } };
  });
  const { organize } = mountAll();
  await mount(React.createElement(organize, kitProps()));
  await act(async () => {
    buttonByField(FIELD_ORGANIZE_BTN)?.click();
  });
  await flush();
  await unmount();
  await act(async () => {
    gate.resolve(undefined);
  });
  await flush();
}

/** 在途润色：whilePending 里把输入框状态换成新的（draftRev / phase / sessionId）并重挂。 */
async function expectWriteBackSkipped(
  initial: KitOverrides,
  whilePending: (pending: {
    props: Record<string, unknown>;
    rerenderWith: () => Promise<void>;
  }) => Promise<void>,
): Promise<string> {
  const gate = Promise.withResolvers<undefined>();
  stubFetch(async (url) => {
    if (url.startsWith(ORGANIZE_URL)) {
      await gate.promise;
      return { body: { ok: true, content: "润色结果" } };
    }
    return { body: { ok: true, csrf: "t", cwd: "/w", entries: [], provider: "p", model: "m" } };
  });
  const { organize } = mountAll();
  const props = kitProps(initial);
  await mount(React.createElement(organize, props));
  await act(async () => {
    buttonByField(FIELD_ORGANIZE_BTN)?.click();
  });
  await flush();
  await whilePending({
    props,
    rerenderWith: async (): Promise<void> => {
      await rerender(React.createElement(organize, props));
    },
  });
  await act(async () => {
    gate.resolve(undefined);
  });
  await flush();
  return buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "";
}

// ── 纯函数 ──────────────────────────────────────────────────────────────────

describe("formatContextSummary", () => {
  beforeEach(domFixtureSetup);

  afterEach(domFixtureTeardown);

  it("目录在前、文件在后，大小按 KB/B 分档，snippet 折行压平", () => {
    const out = formatContextSummary({
      ok: true,
      cwd: "/w",
      truncated: false,
      entries: [
        { name: "sub", isDir: true, sizeBytes: 0 },
        { name: "big.ts", isDir: false, sizeBytes: 4096, snippet: "第一行\n第二行" },
        { name: "small.ts", isDir: false, sizeBytes: 512 },
        { name: "blank.ts", isDir: false, sizeBytes: 0, snippet: "" },
      ],
    });
    assert.match(out, /当前目录: \/w/u);
    assert.match(out, /文件 3 个, 目录 1 个/u);
    assert.ok(out.indexOf("📁 sub/") < out.indexOf("📄 big.ts"), "目录排在文件前");
    assert.match(out, /big\.ts \(4\.0KB\)/u);
    assert.match(out, /small\.ts \(512B\)/u);
    assert.match(out, /第一行 第二行/u, "snippet 换行压平");
    assert.ok(!out.includes("blank.ts   ↳"), "空 snippet 不加箭头");
  });

  it("宿主报了截断 → 摘要必须声明「目录树不完整」（否则模型把没扫到的当成不存在）", () => {
    const out = formatContextSummary({
      ok: true,
      cwd: "/w",
      truncated: true,
      entries: [{ name: "a.ts", isDir: false, sizeBytes: 9 }],
    });
    assert.match(out, /按上限截断/u);
    assert.match(out, /勿据此判断文件不存在/u);
    const plain = formatContextSummary({ ok: true, cwd: "/w", entries: [] });
    assert.ok(!plain.includes("截断"), "未截断时不多塞一行");
  });

  it("无 cwd / 无 entries → 仍产出可发送的摘要头", () => {
    assert.equal(formatContextSummary({ ok: true }).split("\n")[0], "当前目录: (未提供)");
    assert.match(formatContextSummary({ ok: true, entries: [] }), /文件 0 个, 目录 0 个/u);
  });

  it("超大目录摘要发包前按 64 KiB 封顶：保头部整行+固定尾注，UTF-8 安全且幂等", () => {
    const entries = Array.from({ length: 1500 }, (_item, index) => ({
      name: `file-${String(index).padStart(4, "0")}.ts`,
      isDir: false,
      sizeBytes: 1024,
      snippet: `snippet-${"汉".repeat(20)}`,
    }));
    const out = formatContextSummary({ ok: true, cwd: "/w", entries });
    assert.ok(utf8ByteLength(out) <= CONTEXT_SUMMARY_MAX_BYTES);
    assert.equal(
      out.startsWith("当前目录: /w\n文件 1500 个, 目录 0 个\n📄 file-0000.ts"),
      true,
      "保头部整行且不重排",
    );
    assert.equal(out.endsWith(`\n${CONTEXT_SUMMARY_TRUNCATION_NOTE}`), true);
    assert.equal(out.split(CONTEXT_SUMMARY_TRUNCATION_NOTE).length - 1, 1);
    assert.equal(new TextDecoder().decode(new TextEncoder().encode(out)), out, "不拆多字节");
    assert.equal(fitContextSummary(out.split("\n")).text, out, "再次封顶逐字节不变");
  });
});

describe("wire 响应解析器", () => {
  beforeEach(domFixtureSetup);

  afterEach(domFixtureTeardown);

  it("parseContextResponse：完整载荷、缺省字段与坏项按缺省降级", () => {
    const full = parseContextResponse({
      ok: true,
      cwd: "/w",
      truncated: true,
      error: "旧错误",
      entries: [
        { name: "src", isDir: true, sizeBytes: 0 },
        { name: "a.ts", isDir: false, sizeBytes: 2048, snippet: "export" },
        "不是对象",
        { name: 1, isDir: "x", sizeBytes: "z", snippet: 2 },
      ],
    });
    assert.deepEqual(full, {
      ok: true,
      cwd: "/w",
      truncated: true,
      error: "旧错误",
      entries: [
        { name: "src", isDir: true, sizeBytes: 0 },
        { name: "a.ts", isDir: false, sizeBytes: 2048, snippet: "export" },
        { name: "", isDir: false, sizeBytes: 0 },
        { name: "", isDir: false, sizeBytes: 0 },
      ],
    });
    assert.deepEqual(parseContextResponse("不是对象"), { ok: false });
    assert.deepEqual(parseContextResponse({ ok: false, error: 42, entries: "x" }), { ok: false });
  });

  it("parseOrganizeResponse：成功 / 失败 / 非对象", () => {
    assert.deepEqual(parseOrganizeResponse({ ok: true, content: "正文" }), {
      ok: true,
      content: "正文",
    });
    assert.deepEqual(parseOrganizeResponse({ ok: false, error: "超限" }), {
      ok: false,
      error: "超限",
    });
    assert.deepEqual(parseOrganizeResponse("坏回执"), { ok: false });
    assert.deepEqual(
      parseOrganizeResponse({
        ok: true,
        content: "正文",
        observation: {
          durationMs: 1234,
          firstTextDeltaMs: 800,
          firstReasoningDeltaMs: 200,
          promptTokens: 4321,
          sessionId: "绝不透传",
        },
      }),
      {
        ok: true,
        content: "正文",
        observation: {
          durationMs: 1234,
          firstTextDeltaMs: 800,
          firstReasoningDeltaMs: 200,
          promptTokens: 4321,
        },
      },
      "observation 只挑可用的数值字段",
    );
    assert.deepEqual(
      parseOrganizeResponse({ ok: true, content: "正文", observation: { durationMs: -1 } }),
      { ok: true, content: "正文" },
      "没有合法 durationMs 的 observation 整体丢弃",
    );
    assert.deepEqual(
      parseOrganizeResponse({
        ok: true,
        content: "正文",
        observation: { durationMs: 5, firstTextDeltaMs: -1, promptTokens: "x" },
      }),
      { ok: true, content: "正文", observation: { durationMs: 5 } },
      "非法可选数值字段被丢掉，合法字段仍可显示",
    );
    assert.deepEqual(
      parseOrganizeResponse({
        ok: true,
        content: "正文",
        observation: {
          durationMs: 5,
          firstTextDeltaMs: 0.5,
          firstReasoningDeltaMs: 1e30,
          promptTokens: Number.MAX_SAFE_INTEGER + 1,
        },
      }),
      { ok: true, content: "正文", observation: { durationMs: 5 } },
      "非安全整数或分数不进入 UI 观测，避免渲染巨大/非计数读数",
    );
    for (const durationMs of [0.5, 1e30, Number.POSITIVE_INFINITY, Number.NaN]) {
      assert.deepEqual(
        parseOrganizeResponse({ ok: true, content: "正文", observation: { durationMs } }),
        { ok: true, content: "正文" },
        "不合法 durationMs 整体丢弃",
      );
    }
  });
});

describe("rawOrganizeTimeoutMsOf 对同源超时位的快照净化", () => {
  beforeEach(domFixtureSetup);

  afterEach(domFixtureTeardown);

  it("正数透传；非数字/非有限/≤0/缺席 → undefined", () => {
    assert.equal(rawOrganizeTimeoutMsOf({ organizeTimeoutMs: 300_000 }), 300_000);
    assert.equal(rawOrganizeTimeoutMsOf({ organizeTimeoutMs: 0 }), undefined);
    assert.equal(rawOrganizeTimeoutMsOf({ organizeTimeoutMs: -5 }), undefined);
    assert.equal(rawOrganizeTimeoutMsOf({ organizeTimeoutMs: "fast" }), undefined);
    assert.equal(rawOrganizeTimeoutMsOf({ organizeTimeoutMs: Number.NaN }), undefined);
    assert.equal(rawOrganizeTimeoutMsOf({}), undefined, "宿主没投影该位 → undefined");
  });

  it("超出 setTimeout 上界 → 夹到 2^31-1（V8 会把越界延时静默变成 1ms）", () => {
    assert.equal(rawOrganizeTimeoutMsOf({ organizeTimeoutMs: MAX_TIMER_MS }), MAX_TIMER_MS);
    assert.equal(
      rawOrganizeTimeoutMsOf({ organizeTimeoutMs: MAX_TIMER_MS + 1 }),
      MAX_TIMER_MS,
      "越界值必须被夹住，不能原样透传给 setTimeout",
    );
    assert.equal(
      rawOrganizeTimeoutMsOf({ organizeTimeoutMs: Number.POSITIVE_INFINITY }),
      undefined,
      "非有限值走 undefined 回落（而不是 Math.min 把它夹成上界）",
    );
    assert.equal(
      rawOrganizeTimeoutMsOf({ organizeTimeoutMs: 1500.7 }),
      1500,
      "小数取整（setTimeout 会自己截断，这里先落定，省得两端算出不同的值）",
    );
  });

  it("上界夹位对任意大配置值都成立（schema 的 natural() 没有上界）", () => {
    for (const raw of [1, 1000, 60_000, MAX_TIMER_MS - 1, MAX_TIMER_MS, MAX_TIMER_MS + 1, 1e15]) {
      const parsed = rawOrganizeTimeoutMsOf({ organizeTimeoutMs: raw });
      assert.ok(parsed !== undefined, `${String(raw)}：合法值不该被回落`);
      assert.ok(parsed >= 1 && parsed <= MAX_TIMER_MS, `${String(raw)}：解析值必须已夹住`);
      assert.ok(
        organizeFetchTimeoutMs(parsed) <= MAX_TIMER_MS,
        `${String(raw)}：加完余量仍不得越界`,
      );
    }
  });

  it("organizeFetchTimeoutMs：加余量之后仍在可安全 setTimeout 的区间内", () => {
    assert.equal(organizeFetchTimeoutMs(undefined), 125_000, "缺省 = 回落时限 + 5s 余量");
    assert.equal(organizeFetchTimeoutMs(1000), 6000, "最小档 + 余量");
    assert.equal(
      organizeFetchTimeoutMs(MAX_TIMER_MS),
      MAX_TIMER_MS,
      "上界 + 余量会越界，必须加完再夹一次",
    );
    assert.ok(organizeFetchTimeoutMs(MAX_TIMER_MS) <= MAX_TIMER_MS);
  });

  it("organizeFetchTimeoutMs：非有限数与 ≤0 一律回落，不折算成极小超时", () => {
    for (const raw of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -5]) {
      const timeout = organizeFetchTimeoutMs(raw);
      assert.equal(
        Number.isSafeInteger(timeout),
        true,
        `${String(raw)}：必须是可安全 setTimeout 的整数`,
      );
      assert.equal(timeout, 125_000, `${String(raw)}：回落到默认时限 + 余量，不折算成极小值`);
    }
  });
});

describe("organizeStore（最小超时投影）", () => {
  beforeEach(domFixtureSetup);

  afterEach(domFixtureTeardown);

  it("按配置快照身份缓存投影，subscribe 直通 configForms scope", () => {
    const scope = makeScope(snap({ value: {} }));
    const store = organizeStore(scope);
    const first = store.getSnapshot();
    assert.deepEqual(first, { organizeTimeoutMs: undefined });
    assert.equal(store.getSnapshot(), first, "同一快照返回同一投影对象");
    let notified = 0;
    const unsubscribe = store.subscribe(() => {
      notified += 1;
    });
    scope.commit(snap({ value: { organizeTimeoutMs: 300_000 } }));
    assert.equal(notified, 1, "旧投影对象已换代并广播");
    const second = store.getSnapshot();
    assert.deepEqual(second, { organizeTimeoutMs: 300_000 });
    assert.notEqual(second, first, "快照换代 → 投影换代");
    assert.equal(store.getSnapshot(), second, "新快照同样缓存同一对象");
    scope.commit(snap({ value: { organizeTimeoutMs: 0 } }));
    assert.deepEqual(store.getSnapshot(), { organizeTimeoutMs: undefined }, "非法值回落 undefined");
    scope.commit(snap({ value: undefined }));
    assert.deepEqual(
      store.getSnapshot(),
      { organizeTimeoutMs: undefined },
      "value 缺席按空对象投影",
    );
    assert.equal(notified, 3, "每次换代按订阅回调计数");
    unsubscribe();
    scope.commit(snap({ value: { organizeTimeoutMs: 1000 } }));
    assert.equal(notified, 3, "退订后不再通知");
  });

  it("按钮读取实时投影的 organizeTimeoutMs：快照变更后超时立即生效", async () => {
    const gate = Promise.withResolvers<FetchRoute>();
    stubFetch(async (url) => {
      if (url.startsWith(ORGANIZE_URL)) {
        return gate.promise;
      }
      return { body: { ok: true, csrf: "t", cwd: "/w", entries: [], provider: "p", model: "m" } };
    });
    vi.useFakeTimers();
    const { ctx, organize } = mountAll(snap({ value: {} }));
    await mount(React.createElement(organize, kitProps()));
    await act(async () => {
      ctx.scope.commit(snap({ value: { organizeTimeoutMs: 1000 } }));
    });
    const button = buttonByField(FIELD_ORGANIZE_BTN);
    assert.ok(button, "主键存在");
    await act(async () => {
      button.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    assert.equal(stateOf(FIELD_ORGANIZE_BTN), "loading", "请求已发出并进入在途态");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5500);
    });
    assert.equal(stateOf(FIELD_ORGANIZE_BTN), "loading", "配置 1000ms + 5s 余量尚未到期");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    assert.match(
      buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "",
      /润色请求超时/u,
      "客户端在 6000ms 时报超时（不是默认 125 秒）",
    );
    assert.deepEqual(writes, [], "超时不写回");
    vi.useRealTimers();
  });
});

// ── inject 声明与装配 ────────────────────────────────────────────────────────

describe("inject 声明与装配", () => {
  beforeEach(domFixtureSetup);

  afterEach(domFixtureTeardown);

  it("client 半依赖 slots + configForms + locale", () => {
    assert.deepEqual(clientInject, ["slots", "configForms", "locale"]);
  });

  it("apply 取表单用的是本条目的 profile id（cordis.patch.yml 裸 id）", async () => {
    const ctx = makeCtx();
    // type-escape: 测试桩 ctx 只实现 apply 读取的 slots/configForms/locale 子集，越声明收窄到真实 Context 形参
    clientApply(ctx as unknown as Parameters<typeof clientApply>[0]);
    const patch = await readFile(path.join(PKG_DIR, "cordis.patch.yml"), "utf8");
    const entryIds = Array.from(
      patch.matchAll(/^\s*-\s+id:\s*(?<id>\S+)\s*$/gmu),
      (row) => row.groups?.["id"] ?? "",
    ).filter((id) => id !== SHARED_SUPPLIER_ID && id !== "");
    assert.deepEqual(entryIds, [ENTRY_ID], "cordis.patch.yml 只声明一条本包条目");
    assert.deepEqual(ctx.formEntryIds, [ENTRY_ID], "只取一次表单，且 id = 条目 id");
    assert.equal(BUNDLE_PKG, ENTRY_ID, "BUNDLE_PKG = 包名 = 条目 id");
  });

  it("只注入一个润色 dock 控件与一个模型设置卡槽：无模板/角色控件", async () => {
    stubOrganizeOk();
    const { ctx, organize } = mountAll();
    assert.deepEqual(
      [...ctx.slotFactories.keys()].toSorted(),
      [SLOT_BUNDLE_CONFIG, SLOT_INPUT_PLACEHOLDER, SLOT_INPUT_RIGHT].toSorted(),
      "向占位槽、dock 槽与 bundle 配置槽注入",
    );
    assert.equal(
      ctx.registers.filter((reg) => reg.name === SLOT_INPUT_RIGHT).length,
      1,
      "dock 槽只登记一枚控件",
    );
    assert.equal(
      ctx.registers.filter((reg) => reg.name === SLOT_BUNDLE_CONFIG).length,
      1,
      "设置卡槽只登记一个模型设置卡",
    );
    const dock = ctx.registers.find((reg) => reg.name === SLOT_INPUT_RIGHT);
    assert.ok(dock, "dock 控件在位");
    assert.equal(dock.id, ENTRY_ID);
    await mount(React.createElement(organize, kitProps()));
    assert.equal(allButtons().length, 1, "UI 只有一枚润色按钮");
    assert.ok(buttonByField(FIELD_ORGANIZE_BTN), "润色按钮在位");
    assert.equal(byField("dpi-template-btn"), null, "无模板按钮");
    assert.equal(byField("dpi-organize-caret"), null, "无角色菜单 caret");
    assert.equal(byField("dpi-organize-menu"), null, "无角色菜单");
  });

  it("store 订阅沿 configForms scope 通知并投影 organizeTimeoutMs", () => {
    const { ctx } = mountAll();
    const dockReg = ctx.registers.find((reg) => reg.name === SLOT_INPUT_RIGHT);
    const injected = dockReg?.inject?.() as { hooks: { card: unknown } } | undefined;
    assert.ok(injected !== undefined);
    const store = injected.hooks.card;
    assert.ok(isStoreView(store), "hooks.card 暴露 getSnapshot / subscribe");
    let notified = 0;
    const unsubscribe = store.subscribe(() => {
      notified += 1;
    });
    ctx.scope.commit(snap({ value: { organizeTimeoutMs: 300_000 } }));
    assert.equal(notified, 1, "换代即通知");
    const projected = store.getSnapshot();
    assert.ok(isOrganizeSnapshot(projected));
    assert.equal(projected.organizeTimeoutMs, 300_000, "投影读出新配置");
    unsubscribe();
    ctx.scope.commit(snap({ value: { organizeTimeoutMs: 1000 } }));
    assert.equal(notified, 1, "退订后不再通知");
  });

  it("占位文案只提润色（中英都不提模板/角色/导入/菜单）", () => {
    const zhPlaceholder = tZh("inputPlaceholder");
    const enPlaceholder = tEn("inputPlaceholder");
    assert.equal(zhPlaceholder, UI_MESSAGES.zh.inputPlaceholder);
    assert.equal(enPlaceholder, UI_MESSAGES.en.inputPlaceholder);
    assert.match(zhPlaceholder, /润色/u);
    assert.doesNotMatch(zhPlaceholder, /模板|角色|导入|▾|目录/u);
    assert.match(enPlaceholder, /Polish/u);
    assert.doesNotMatch(enPlaceholder, /template|role|import|▾|directory/iu);
  });

  it("先装新 reader 后跑旧 ctx 的 disposer：不会撤下新 reader", async () => {
    const first = makeCtx();
    // type-escape: 测试桩 ctx 只实现 apply 读取的 slots/configForms/locale 子集，越声明收窄到真实 Context 形参
    clientApply(first as unknown as Parameters<typeof clientApply>[0]);
    stubOrganizeOk();
    const { organize } = mountAll();
    drainDisposers(first);
    writes.length = 0;
    await mount(React.createElement(organize, kitProps()));
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.deepEqual(writes, ["整理后的要求"], "后装上的 reader 仍正常工作");
  });

  it("无远端挂载时报远程读面不可用；注入替身读取方法后可润色", async () => {
    const { organize } = mountAll(undefined, tZh, { remote: "missing" });
    writes.length = 0;
    await mount(React.createElement(organize, kitProps()));
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.match(
      buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "",
      /远程读面不可用：宿主网关没有挂上 inputPolish/u,
    );
    assert.deepEqual(writes, [], "不可用时不写回");
    setInputPolishReader(fetchReader());
    stubOrganizeOk();
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.deepEqual(writes, ["整理后的要求"], "注入替身后顺利写回");
  });
});

// ── 润色按钮 ────────────────────────────────────────────────────────────────

describe("观测读数格式化", () => {
  it("毫秒读数在 ms/s/m 之间切换，并避免 60s 进位残留", () => {
    assert.equal(formatObservationMs(0), "0ms");
    assert.equal(formatObservationMs(999), "999ms");
    assert.equal(formatObservationMs(1000), "1.0s");
    assert.equal(formatObservationMs(3456), "3.5s");
    assert.equal(formatObservationMs(59_440), "59.4s");
    assert.equal(formatObservationMs(59_960), "1m");
    assert.equal(formatObservationMs(65_200), "1m 5s");
    assert.equal(formatObservationMs(120_000), "2m");
  });

  it("无可显示首字时只显示可得片段", () => {
    assert.deepEqual(observationTextOf({ durationMs: 700 }, tZh), {
      text: "总耗时 700ms",
      title: "上次润色：总耗时 700ms",
      lines: ["总耗时 700ms"],
    });
  });
});

describe("润色按钮（OrganizeButton）", () => {
  beforeEach(domFixtureSetup);

  afterEach(domFixtureTeardown);

  it("空闲态只渲染一枚主键；点主键走三段请求并写回润色结果", async () => {
    stubOrganizeOk();
    const { organize } = mountAll();
    writes.length = 0;
    await mount(React.createElement(organize, kitProps()));
    assert.equal(stateOf(FIELD_ORGANIZE_BTN), "idle");
    assert.equal(allButtons().length, 1, "无模板/角色附加控件");
    assert.equal(textOf(buttonByField(FIELD_ORGANIZE_BTN)), tZh("organizeIdle"));
    assert.equal(buttonByField(FIELD_ORGANIZE_BTN)?.title, tZh("organizeIdleTitle"));
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    const posted = fetchCalls
      .map((call) => call.url.split("?")[0] ?? "")
      .toSorted((left, right) => left.localeCompare(right));
    assert.deepEqual(posted, [CONTEXT_URL, MODEL_URL, ORGANIZE_URL]);
    assert.deepEqual(writes, ["整理后的要求"], "成功后替换输入框");
    const post = fetchCalls.find((call) => call.init.method === "POST");
    assert.ok(post, "organize 是 POST");
    const body = jsonRecordOf(post.init.body);
    assert.equal(body["prompt"], "原始草稿");
    assert.equal(body["sessionId"], "s1");
    assert.equal("roleText" in body, false, "润色不带角色");
    assert.match(String(body["entriesSummary"]), /📁 sub\//u, "目录摘要已提交");
    assert.equal(
      buttonByField(FIELD_ORGANIZE_BTN)?.title,
      tZh("organizeIdleTitle"),
      "成功后按钮回到空闲态",
    );
    assert.equal(byField("dpi-usage"), null, "旧宿主回执没有 observation 时不显示读数");
  });

  it("成功回执带 observation → 按钮旁 info 图标，hover title 与点击弹层显示完整读数，下一次点击清空", async () => {
    stubOrganizeOk({
      ok: true,
      content: "整理后的要求",
      observation: {
        durationMs: 3456,
        firstTextDeltaMs: 789,
        firstReasoningDeltaMs: 321,
        promptTokens: 1234,
      },
    });
    const { organize } = mountAll();
    await mount(React.createElement(organize, kitProps()));
    assert.equal(byField("dpi-usage"), null, "未有观测时不渲染读数");
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    const usage = byField("dpi-usage");
    assert.ok(usage, "成功后出现观测控件");
    assert.equal(usage.tagName, "DETAILS");
    assert.equal((usage as HTMLDetailsElement).open, false, "默认收起，不占输入区版面");
    const trigger = byField("dpi-usage-trigger");
    assert.ok(trigger, "存在查看观测的图标按钮");
    assert.equal(trigger.tagName, "SUMMARY");
    const expectedText = "思考首 token 321ms · 正文首 token 789ms · 总耗时 3.5s · 输入 1234 tokens";
    assert.equal(trigger.title, `上次润色：${expectedText}`);
    assert.equal(trigger.getAttribute("aria-label"), tZh("organizeUsageOpen"));
    assert.equal(
      textOf(buttonByField(FIELD_ORGANIZE_BTN)),
      tZh("organizeIdle"),
      "主按钮不再附带内联读数",
    );
    const panel = byField("dpi-usage-panel");
    assert.ok(panel);
    assert.match(textOf(panel), /上次润色的过程信息/u);
    for (const line of [
      "思考首 token 321ms",
      "正文首 token 789ms",
      "总耗时 3.5s",
      "输入 1234 tokens",
      tZh("organizeUsageNote"),
    ]) {
      assert.equal(textOf(panel).includes(line), true, `弹层包含完整读数：${line}`);
    }
    await press(trigger);
    assert.equal((usage as HTMLDetailsElement).open, true, "点击图标展开完整过程信息");
    await press(trigger);
    assert.equal((usage as HTMLDetailsElement).open, false, "再次点击收起");
    assert.equal(writes.at(-1), "整理后的要求");
    stubFetch((url) =>
      url.startsWith(ORGANIZE_URL)
        ? { body: { ok: false, error: "模型不可用" } }
        : { body: { ok: true, cwd: "/w", entries: [], provider: "p", model: "m" } },
    );
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.equal(byField("dpi-usage"), null, "新一次点击开始就清空旧读数");
    assert.match(buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "", /模型不可用/u);
  });

  it("英文界面也显示本地化的上次润色观测弹层", async () => {
    stubOrganizeOk({
      ok: true,
      content: "polished",
      observation: { durationMs: 1300, firstTextDeltaMs: 600, promptTokens: 12 },
    });
    const { organize } = mountAll(undefined, tEn);
    await mount(React.createElement(organize, kitProps()));
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    const trigger = byField("dpi-usage-trigger");
    const panel = byField("dpi-usage-panel");
    assert.ok(trigger);
    assert.ok(panel);
    assert.match(trigger.title, /^Last polish: /u);
    assert.equal(trigger.getAttribute("aria-label"), tEn("organizeUsageOpen"));
    assert.equal(textOf(panel).includes(tEn("organizeUsageHeading")), true);
    assert.equal(textOf(panel).includes("first text token 600ms"), true);
    assert.equal(textOf(panel).includes("total 1.3s"), true);
    assert.equal(textOf(panel).includes("input 12 tokens"), true);
    assert.equal(textOf(panel).includes(tEn("organizeUsageNote")), true);
    assert.doesNotMatch(textOf(panel), /\p{Script=Han}/u, "英文弹层不混中文");
  });

  it("失败：host 回 ok:false → 输入框保持原值并显示失败态（4 秒后回常态）", async () => {
    stubFetch((url) =>
      url.startsWith(ORGANIZE_URL)
        ? { body: { ok: false, error: "模型 context 超限" } }
        : { body: { ok: true, csrf: "tok", cwd: "/w", entries: [], provider: "p", model: "m" } },
    );
    const { organize } = mountAll();
    vi.useFakeTimers();
    await mount(React.createElement(organize, kitProps()));
    const button = buttonByField(FIELD_ORGANIZE_BTN);
    assert.ok(button, "主键存在");
    await act(async () => {
      button.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    assert.equal(writes.length, 0, "失败绝不覆写草稿");
    assert.equal(stateOf(FIELD_ORGANIZE_BTN), "error");
    assert.match(text(), /失败/u);
    assert.match(button.title, /模型 context 超限/u);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });
    assert.equal(stateOf(FIELD_ORGANIZE_BTN), "idle", "闪烁自动结束");
    vi.useRealTimers();
  });

  it("连续失败清除上一轮闪烁定时器：第二次失败重新计时 4 秒", async () => {
    stubFetch((url) =>
      url.startsWith(ORGANIZE_URL)
        ? { body: { ok: false, error: "模型不可用" } }
        : { body: { ok: true, csrf: "tok", cwd: "/w", entries: [], provider: "p", model: "m" } },
    );
    const { organize } = mountAll();
    vi.useFakeTimers();
    await mount(React.createElement(organize, kitProps()));
    const button = buttonByField(FIELD_ORGANIZE_BTN);
    assert.ok(button, "主键存在");
    await act(async () => {
      button.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    assert.equal(stateOf(FIELD_ORGANIZE_BTN), "error");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    assert.equal(stateOf(FIELD_ORGANIZE_BTN), "error");
    await act(async () => {
      button.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    assert.equal(stateOf(FIELD_ORGANIZE_BTN), "error");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    assert.equal(stateOf(FIELD_ORGANIZE_BTN), "error", "上一轮定时器已清除，不提前复位");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    assert.equal(stateOf(FIELD_ORGANIZE_BTN), "idle", "第二次失败重新计时 4 秒后复位");
    vi.useRealTimers();
  });

  it("失败闪烁期间卸载：清理定时器且不抛错", async () => {
    stubFetch((url) =>
      url.startsWith(ORGANIZE_URL)
        ? { body: { ok: false, error: "模型不可用" } }
        : { body: { ok: true, csrf: "tok", cwd: "/w", entries: [], provider: "p", model: "m" } },
    );
    const { organize } = mountAll();
    vi.useFakeTimers();
    await mount(React.createElement(organize, kitProps()));
    await act(async () => {
      buttonByField(FIELD_ORGANIZE_BTN)?.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    assert.equal(stateOf(FIELD_ORGANIZE_BTN), "error");
    await unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    assert.deepEqual(writes, [], "卸载后不产生写回");
    vi.useRealTimers();
  });

  it("context 失败 → 上下文失败文案；model 失败 → 读模型失败文案", async () => {
    stubFetch((url) => {
      if (url.startsWith(CONTEXT_URL)) {
        return { body: { ok: false, error: "无法确定会话 cwd" } };
      }
      return { body: { ok: true, csrf: "tok", provider: "p", model: "m" } };
    });
    const { organize } = mountAll();
    await mount(React.createElement(organize, kitProps()));
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.match(
      buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "",
      /目录上下文读取失败：无法确定会话 cwd/u,
      "host 给的原文必须原样带出，不能吞成通用文案",
    );

    stubFetch((url) => {
      if (url.startsWith(MODEL_URL)) {
        return { body: { ok: false, error: "没有可用的模型服务" } };
      }
      return { body: { ok: true, csrf: "tok", cwd: "/w", entries: [] } };
    });
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.match(
      buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "",
      /读取模型失败：没有可用的模型服务/u,
    );

    stubFetch((url) =>
      url.startsWith(CONTEXT_URL)
        ? { body: "整个响应不是对象" }
        : { body: { ok: true, csrf: "tok", provider: "p", model: "m" } },
    );
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.match(
      buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "",
      /目录上下文读取失败：未知错误/u,
      "非对象回执连 error 都取不到 → 回落未知错误而不是崩",
    );

    stubFetch((url) =>
      url.startsWith(MODEL_URL)
        ? { body: { ok: true, csrf: "tok", provider: "p" } }
        : { body: { ok: true, csrf: "tok", cwd: "/w", entries: [] } },
    );
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.match(
      buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "",
      /读取模型失败/u,
      "缺 model 字段同样算读模型失败",
    );

    stubFetch((url) =>
      url.startsWith(MODEL_URL)
        ? { body: { ok: true, csrf: "tok", model: "m" } }
        : { body: { ok: true, csrf: "tok", cwd: "/w", entries: [] } },
    );
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.match(
      buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "",
      /读取模型失败/u,
      "缺 provider 字段同样算读模型失败",
    );
  });

  it("润色回执整体不是对象或 ok 但缺 content → 报「润色失败（未知错误）」", async () => {
    let orgBody: unknown = "不是对象";
    stubFetch((url) =>
      url.startsWith(ORGANIZE_URL)
        ? { body: orgBody }
        : { body: { ok: true, csrf: "t", cwd: "/w", entries: [], provider: "p", model: "m" } },
    );
    const { organize } = mountAll();
    writes.length = 0;
    await mount(React.createElement(organize, kitProps()));
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.match(
      buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "",
      /润色失败（未知错误）/u,
      "回执坏到没有 error 时也要有话说",
    );
    assert.deepEqual(writes, [], "坏回执绝不覆写草稿");
    orgBody = { ok: true };
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.match(
      buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "",
      /润色失败（未知错误）/u,
      "ok:true 但内容缺席同样是坏回执",
    );
    assert.deepEqual(writes, [], "缺 content 绝不覆写草稿");
  });

  it("宿主回执带 reasoningEffort / 目录被截断 → 截断事实随摘要进 prompt", async () => {
    stubFetch((url) => {
      if (url.startsWith(CONTEXT_URL)) {
        return {
          body: {
            ok: true,
            csrf: "tok-ctx",
            cwd: "/w",
            truncated: true,
            entries: [{ name: "a.ts", isDir: false, sizeBytes: 9 }],
          },
        };
      }
      if (url.startsWith(MODEL_URL)) {
        return {
          body: { ok: true, csrf: "tok-model", provider: "p", model: "m", reasoningEffort: "high" },
        };
      }
      return { body: { ok: true, content: "整理后的要求" } };
    });
    const { organize } = mountAll();
    writes.length = 0;
    await mount(React.createElement(organize, kitProps()));
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    const post = fetchCalls.find((call) => call.init.method === "POST");
    const body = jsonRecordOf(post?.init.body);
    assert.match(String(body["entriesSummary"]), /按上限截断/u, "截断声明必须提交给模型");
    assert.deepEqual(writes, ["整理后的要求"]);
  });

  it("空草稿 / useInput 缺席 / 草稿 undefined → 直接报输入框为空", async () => {
    stubOrganizeOk();
    const { organize } = mountAll();
    await mount(React.createElement(organize, kitProps({ useInput: undefined })));
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.match(buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "", /输入框为空/u);
    writes.length = 0;
    const undefinedDraftProps = kitProps({
      sessionId: undefined,
      useInput: inputView({ draft: undefined }),
    });
    await mount(React.createElement(organize, undefinedDraftProps));
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.match(buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "", /输入框为空/u);
    assert.deepEqual(writes, []);
  });

  it.each(["http", "network", "abort"] as const)(
    "transport 失败（%s）→ 可见错误",
    async (throwOn) => {
      stubFetch((url) =>
        url.startsWith(ORGANIZE_URL)
          ? { throwOn }
          : { body: { ok: true, csrf: "t", cwd: "/w", entries: [], provider: "p", model: "m" } },
      );
      const { organize } = mountAll();
      writes.length = 0;
      await mount(React.createElement(organize, kitProps()));
      await press(buttonByField(FIELD_ORGANIZE_BTN));
      assert.match(buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "", /润色失败/u);
      assert.deepEqual(writes, [], `${throwOn} 失败绝不覆写草稿`);
    },
  );

  it("响应坏形状（非对象 / 字段类型错）→ 按缺省降级且不炸", async () => {
    stubFetch((url) => {
      if (url.startsWith(CONTEXT_URL)) {
        return {
          body: {
            ok: true,
            cwd: 5,
            truncated: false,
            entries: ["不是对象", { name: 1, isDir: "x", sizeBytes: "z", snippet: 2 }],
          },
        };
      }
      if (url.startsWith(MODEL_URL)) {
        return { body: "not-an-object" };
      }
      return { body: { ok: true, content: "结果" } };
    });
    const { organize } = mountAll();
    writes.length = 0;
    await mount(React.createElement(organize, kitProps()));
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.match(buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "", /读取模型失败/u);
    assert.deepEqual(writes, []);
  });

  it("写回动作缺失 → 按钮禁用并在发请求之前就说明原因（不烧 LLM 调用）", async () => {
    const calls: string[] = [];
    stubFetch((url) => {
      calls.push(url);
      return { body: { ok: true, csrf: "t", cwd: "/w", entries: [], provider: "p", model: "m" } };
    });
    const { organize } = mountAll();
    await mount(React.createElement(organize, kitProps({ inputActions: undefined })));
    const btn = buttonByField(FIELD_ORGANIZE_BTN);
    assert.ok(btn, "润色按钮在位");
    assert.equal(btn.disabled, true, "润色结果无处可写时按钮就该是禁用的");
    assert.match(btn.title, /输入框动作不可用/u);
    await press(btn);
    assert.deepEqual(calls, [], "不该发请求");
  });

  it("写回动作在润色途中失效 → 明确错误（不静默吞掉一次已付费的调用）", async () => {
    stubOrganizeOk();
    const { organize } = mountAll();
    const props = kitProps();
    const actions = props["inputActions"] as { setDraft?: (value: string) => void };
    await mount(React.createElement(organize, props));
    assert.equal(buttonByField(FIELD_ORGANIZE_BTN)?.disabled, false, "渲染时动作还在，按钮可点");
    delete actions.setDraft;
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.match(
      buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "",
      /输入框动作不可用/u,
      "写不回就该说一句，而不是无声失败",
    );
    assert.deepEqual(writes, [], "内容没有写回去");
  });

  it("宿主只给 setDraft 时润色仍写回（版本按最近一帧核对）", async () => {
    stubOrganizeOk();
    const { organize } = mountAll();
    const props: Record<string, unknown> = {
      ...kitProps(),
      inputActions: {
        setDraft: (value: string): void => {
          writes.push(value);
        },
      },
    };
    await mount(React.createElement(organize, props));
    await press(buttonByField(FIELD_ORGANIZE_BTN));
    assert.deepEqual(writes, ["整理后的要求"]);
  });

  it("loading 期间重复点击被门禁（DOM disabled + 组件内 inFlight 双保险）", async () => {
    const gate = Promise.withResolvers<undefined>();
    stubFetch(async (url) => {
      if (url.startsWith(ORGANIZE_URL)) {
        await gate.promise;
        return { body: { ok: true, content: "迟到结果" } };
      }
      return { body: { ok: true, csrf: "t", cwd: "/w", entries: [], provider: "p", model: "m" } };
    });
    const { organize } = mountAll();
    await mount(React.createElement(organize, kitProps()));
    const first = buttonByField(FIELD_ORGANIZE_BTN);
    assert.ok(first, "主键存在");
    await act(async () => {
      first.click();
    });
    await flush();
    assert.equal(stateOf(FIELD_ORGANIZE_BTN), "loading");
    await clickViaProps(buttonByField(FIELD_ORGANIZE_BTN));
    await act(async () => {
      gate.resolve(undefined);
    });
    await flush();
    const organizeCalls = fetchCalls.filter((call) => call.url.startsWith(ORGANIZE_URL));
    assert.equal(organizeCalls.length, 1, "第二次点击被 loading 门禁");
    assert.deepEqual(writes, ["迟到结果"], "未作废的首个结果照常写回");
  });

  it("同一轮事件里连点两次只发一次请求（渲染态 loading 拦不住同步重入）", async () => {
    const gate = Promise.withResolvers<undefined>();
    stubFetch(async (url) => {
      if (url.startsWith(ORGANIZE_URL)) {
        await gate.promise;
        return { body: { ok: true, content: "迟到结果" } };
      }
      return { body: { ok: true, csrf: "t", cwd: "/w", entries: [], provider: "p", model: "m" } };
    });
    const { organize } = mountAll();
    await mount(React.createElement(organize, kitProps()));
    const button = buttonByField(FIELD_ORGANIZE_BTN);
    assert.ok(button, "主键存在");
    await act(async () => {
      const onClick = handlerOf(button, "onClick");
      onClick();
      onClick();
    });
    await act(async () => {
      gate.resolve(undefined);
    });
    await flush();
    const calls = fetchCalls.filter((call) => call.url.startsWith(ORGANIZE_URL));
    assert.equal(calls.length, 1, "同步重入只该发一枪");
    assert.deepEqual(writes, ["迟到结果"], "在途那一发的结果照常写回");
  });

  it("在途成功响应被卸载作废（seq 代次校验：不写回、不 setState）", async () => {
    await expectStaleDiscarded({ ok: true, content: "卸载后才到" });
    assert.deepEqual(writes, [], "成功支：卸载后不写回");
  });

  it("在途失败响应被卸载作废（错误支同样不 setState）", async () => {
    await expectStaleDiscarded({ ok: false, error: "卸载后才到" });
    assert.deepEqual(writes, [], "失败支：卸载后不写回");
    assert.ok(byField(FIELD_ORGANIZE_BTN) === null, "组件已卸载，无残留失败态");
  });

  it("润色期间草稿被编辑 → 不覆盖新草稿，并报「未写回」", async () => {
    const title = await expectWriteBackSkipped({}, async ({ props, rerenderWith }) => {
      props["useInput"] = inputView({ draft: "用户新输入", draftRev: 1 });
      await rerenderWith();
    });
    assert.deepEqual(writes, [], "用户的新草稿不被覆盖");
    assert.match(title, /输入框内容已变化/u, "失败反馈说明没有写回");
  });

  it("润色期间进入提交态 → 不写回；退回 plain 后旧结果仍不写", async () => {
    const title = await expectWriteBackSkipped({}, async ({ props, rerenderWith }) => {
      props["useInput"] = inputView({ phase: "sending" });
      await rerenderWith();
      props["useInput"] = inputView({ phase: "plain" });
      await rerenderWith();
    });
    assert.deepEqual(writes, [], "整段提交期内返回的结果一律不写");
    assert.match(title, /输入框内容已变化/u);
  });

  it("润色期间一直停留在提交态 → 返回时按当前 phase 直接拒绝写回", async () => {
    const title = await expectWriteBackSkipped({}, async ({ props, rerenderWith }) => {
      props["useInput"] = inputView({ phase: "sending" });
      await rerenderWith();
    });
    assert.deepEqual(writes, [], "提交态下的结果不写回");
    assert.match(title, /输入框内容已变化/u);
  });

  it("润色期间输入动作对象更换（facade 重挂）→ 不写回", async () => {
    const title = await expectWriteBackSkipped({}, async ({ props, rerenderWith }) => {
      props["inputActions"] = {
        setDraft: (value: string): void => {
          writes.push(value);
        },
      };
      await rerenderWith();
    });
    assert.deepEqual(writes, [], "旧动作对象的票据作废");
    assert.match(title, /输入框内容已变化/u);
  });

  it("润色期间切换会话 → 结果不落进另一个会话", async () => {
    const title = await expectWriteBackSkipped({}, async ({ props, rerenderWith }) => {
      props["sessionId"] = "s2";
      props["inputActions"] = {
        setDraft: (value: string): void => {
          writes.push(value);
        },
      };
      props["useInput"] = inputView({ draft: "另一个会话的草稿" });
      await rerenderWith();
    });
    assert.deepEqual(writes, [], "旧会话的润色结果不写进新会话");
    assert.match(title, /输入框内容已变化/u);
  });

  it("提交态下主按钮禁用并说明原因", async () => {
    stubOrganizeOk();
    const { organize } = mountAll();
    const sendingProps = kitProps({ useInput: inputView({ phase: "sending" }) });
    await mount(React.createElement(organize, sendingProps));
    const btn = buttonByField(FIELD_ORGANIZE_BTN);
    assert.ok(btn, "润色按钮在位");
    assert.equal(btn.disabled, true, "提交中不发起润色");
    assert.match(btn.title, /输入框正在提交/u);
    await press(btn);
    assert.deepEqual(writes, []);
    assert.deepEqual(fetchCalls, [], "提交态不发请求");
  });
});

// ── 客户端超时与卸载清理 ────────────────────────────────────────────────────

describe("客户端超时与卸载清理", () => {
  beforeEach(domFixtureSetup);

  afterEach(domFixtureTeardown);

  it("润色请求 125 秒未完成 → 超时错误可见（客户端不悬挂）", async () => {
    stubFetch(async (url) => {
      if (!url.startsWith(ORGANIZE_URL)) {
        return { body: { ok: true, cwd: "/w", entries: [], provider: "p", model: "m" } };
      }
      const gate = Promise.withResolvers<FetchRoute>();
      return gate.promise;
    });
    const { organize } = mountAll();
    vi.useFakeTimers();
    await mount(React.createElement(organize, kitProps()));
    const button = buttonByField(FIELD_ORGANIZE_BTN);
    assert.ok(button, "主键存在");
    await act(async () => {
      button.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(126_000);
    });
    assert.match(
      buttonByField(FIELD_ORGANIZE_BTN)?.title ?? "",
      /润色失败：润色请求超时/u,
      "客户端超时走 LocalizedOrganizeError，界面按当前语言渲染",
    );
    assert.deepEqual(writes, [], "超时不写回");
    vi.useRealTimers();
  });

  it("插件卸载：不写 document.head；清理绝不 dispose provider 持有的表单", async () => {
    const append = vi.spyOn(document.head, "append");
    try {
      const ctx = makeCtx();
      // type-escape: 测试桩 ctx 只实现 apply 读取的 slots/configForms/locale 子集，越声明收窄到真实 Context 形参
      clientApply(ctx as unknown as Parameters<typeof clientApply>[0]);
      assert.equal(
        append.mock.calls.length,
        0,
        "样式由宿主 renderer 管理，客户端不得写 document.head",
      );
      assert.throws(() => {
        ctx.scope.dispose();
      }, /不得 dispose/u);
      assert.doesNotThrow(() => {
        drainDisposers(ctx);
      });
      await flush();
      assert.equal(append.mock.calls.length, 0, "卸载路径也不得写 document.head");
    } finally {
      append.mockRestore();
    }
  });

  it("三个槽的 disposer 各自注销 occupant", () => {
    const ctx = makeCtx();
    // type-escape: 测试桩 ctx 只实现 apply 读取的 slots/configForms/locale 子集，越声明收窄到真实 Context 形参
    clientApply(ctx as unknown as Parameters<typeof clientApply>[0]);
    const dockFactory = ctx.slotFactories.get(SLOT_INPUT_RIGHT);
    const placeholderFactory = ctx.slotFactories.get(SLOT_INPUT_PLACEHOLDER);
    const configFactory = ctx.slotFactories.get(SLOT_BUNDLE_CONFIG);
    assert.ok(dockFactory && placeholderFactory && configFactory, "三个槽都已注入工厂");
    assert.equal(ctx.registers.length, 0, "inject 只登记工厂，框架调用时才占位");
    const disposeDock = dockFactory();
    const disposePlaceholder = placeholderFactory();
    const disposeConfig = configFactory();
    assert.equal(ctx.registers.length, 3, "润色按钮 + 占位提示 + 设置卡");
    disposeDock?.();
    assert.equal(ctx.registers.length, 2, "注销润色按钮");
    assert.equal(
      ctx.registers.some((reg) => reg.name === SLOT_INPUT_PLACEHOLDER),
      true,
    );
    assert.equal(
      ctx.registers.some((reg) => reg.name === SLOT_BUNDLE_CONFIG),
      true,
    );
    disposePlaceholder?.();
    assert.equal(ctx.registers.length, 1, "注销占位提示");
    disposeConfig?.();
    assert.equal(ctx.registers.length, 0, "注销后槽位清空");
  });
});

// ── 字典与双语（@deepseek-ai/dsh-client-locale 契约）──────────────────────────

describe("字典与双语（@deepseek-ai/dsh-client-locale 契约）", () => {
  beforeEach(domFixtureSetup);

  afterEach(domFixtureTeardown);

  afterAll(() => {
    assert.ok(tCalls.length > 0, "登记面不该是空的：t 一次都没被调用说明桩接错了");
    const table: Record<string, string> = { ...UI_MESSAGES.zh };
    for (const { key, params } of tCalls) {
      const zh = table[key];
      assert.ok(zh !== undefined, `t 落到字典外的键 ${key}`);
      const expected = [...placeholders(zh)].toSorted();
      const actual = Object.keys(params).toSorted();
      assert.deepEqual(
        actual,
        expected,
        `${key} 的调用参数 ${actual.join(",")} 与占位符 ${expected.join(",")} 不一致`,
      );
    }
  });

  it("apply 向官方 locale 一次性注册本包两语字典（同 ns，zh/en 齐）", () => {
    const ctx = makeCtx();
    // type-escape: 测试桩 ctx 只实现 apply 读取的 slots/configForms/locale 子集，越声明收窄到真实 Context 形参
    clientApply(ctx as unknown as Parameters<typeof clientApply>[0]);
    assert.deepEqual(
      ctx.localeCalls.map((row) => row.ns),
      [ENTRY_ID],
      "字典按新包 NS 注册进官方 locale，且只注册一次",
    );
    const localeCall = ctx.localeCalls.at(0);
    assert.ok(localeCall, "字典注册记录在位");
    assert.equal(localeCall.dicts.zh.dockOrganizeEntry, UI_MESSAGES.zh.dockOrganizeEntry);
    assert.equal(localeCall.dicts.en.dockOrganizeEntry, UI_MESSAGES.en.dockOrganizeEntry);
  });

  it("两语字典键集一致、占位符集合一致，且无模板/角色/导入残留键", () => {
    const zhKeys = Object.keys(UI_MESSAGES.zh).toSorted();
    const enKeys = Object.keys(UI_MESSAGES.en).toSorted();
    assert.deepEqual(zhKeys, enKeys, "zh/en 键集一致");
    assert.ok(zhKeys.length >= 17, "保留润色按钮与错误链路所需文案");
    const interpolated = zhKeys.filter((key) => {
      const zh = zhTable[key] ?? "";
      const en = enTable[key] ?? "";
      return zh.includes("{") || en.includes("{");
    });
    assert.ok(interpolated.length >= 3, "带变量的整句都走官方插值，不是手工拼串");
    for (const key of interpolated) {
      assert.deepEqual(
        placeholders(enTable[key] ?? ""),
        placeholders(zhTable[key] ?? ""),
        `${key} 占位符不一致`,
      );
    }
    for (const key of [
      "dockTemplatesEntry",
      "templatesAria",
      "rolesSection",
      "importRoles",
      "organizeCaretAria",
      "builtinLoading",
    ]) {
      assert.equal(Object.hasOwn(UI_MESSAGES.zh, key), false, `旧键已移除: ${key}`);
      assert.equal(Object.hasOwn(UI_MESSAGES.en, key), false, `旧键已移除: ${key}`);
    }
    for (const key of zhKeys) {
      assert.ok((zhTable[key] ?? "").length > 0, `${key} 中文文案非空`);
      assert.ok((enTable[key] ?? "").length > 0, `${key} 英文文案非空`);
    }
  });

  it("en 字典渲染润色按钮与占位提示：英文且不残留中文", async () => {
    stubOrganizeOk();
    const { ctx, organize } = mountAll(undefined, tEn);
    await mount(React.createElement(organize, kitProps()));
    const button = buttonByField(FIELD_ORGANIZE_BTN);
    assert.ok(button, "润色按钮在位");
    assert.equal(textOf(button), "Polish", "英文主键文案");
    assert.equal(button.title, tEn("organizeIdleTitle"), "英文 title");
    assert.doesNotMatch(text(), /\p{Script=Han}/u, "按钮不混中文");
    assert.doesNotMatch(button.title, /\p{Script=Han}/u, "title 不混中文");
    const placeholderReg = ctx.registers.find((reg) => reg.name === SLOT_INPUT_PLACEHOLDER);
    assert.ok(placeholderReg, "占位提示已注册");
    const placeholderInjected = placeholderReg.inject?.() as { t: Translate } | undefined;
    assert.ok(placeholderInjected, "占位 inject 带 t");
    const placeholderView = placeholderReg.component as (props: {
      matched: boolean;
      t: Translate;
    }) => string;
    assert.equal(
      placeholderView({ matched: true, t: placeholderInjected.t }),
      tEn("inputPlaceholder"),
    );
    assert.doesNotMatch(tEn("inputPlaceholder"), /\p{Script=Han}/u, "英文占位不混中文");
  });

  it("zh 字典渲染：中文按钮与 title 在位", async () => {
    stubOrganizeOk();
    const { organize } = mountAll();
    await mount(React.createElement(organize, kitProps()));
    const button = buttonByField(FIELD_ORGANIZE_BTN);
    assert.ok(button, "润色按钮在位");
    assert.equal(textOf(button), tZh("organizeIdle"));
    assert.equal(button.title, tZh("organizeIdleTitle"));
  });
});

// ── 模型目录读取（model-catalog）──────────────────────────────────────────

describe("模型目录读取（model-catalog）", () => {
  beforeEach(domFixtureSetup);

  afterEach(domFixtureTeardown);

  it("key 编解码：空 key 归空，组合键按首个 NUL 还原", () => {
    const key = modelSelectionKey("prov", "model");
    assert.deepEqual(parseModelSelectionKey(key), { provider: "prov", model: "model" });
    assert.deepEqual(parseModelSelectionKey("plain"), { provider: "", model: "" });
    assert.deepEqual(parseModelSelectionKey(modelSelectionKey("p", "m/with/slash")), {
      provider: "p",
      model: "m/with/slash",
    });
  });

  it("parseModelCatalogResponse：有效分组过滤坏项、去重并保留默认名称", () => {
    const parsed = parseModelCatalogResponse({
      ok: true,
      value: {
        groups: [
          null,
          { id: 1, models: [] },
          { id: "", models: [] },
          { id: "p1", name: "", models: "bad" },
          {
            id: "p1",
            name: "Provider One",
            models: [
              null,
              { id: 2 },
              { id: "", name: "x" },
              {
                id: "m1",
                name: "",
                reasoning: {
                  efforts: [
                    null,
                    { id: "e1", name: "Effort" },
                    { id: "e1", name: "dup" },
                    { id: "e2", name: "E2", description: "desc" },
                    { id: "e3", name: "E3", description: "" },
                    { id: "e5", name: "" },
                    { id: "", name: "bad" },
                    { id: "e4", name: 1 },
                  ],
                },
              },
              { id: "m1", name: "dup" },
              { id: "m2", name: "Model Two", reasoning: { efforts: "bad" } },
            ],
          },
          { id: "p2", models: [{ id: "m3" }] },
        ],
      },
    });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.partial, false);
    assert.deepEqual(
      parsed.options.map((option) => ({
        provider: option.provider,
        model: option.model,
        label: option.label,
        efforts: option.efforts,
      })),
      [
        {
          provider: "p1",
          model: "m1",
          label: "Provider One · m1",
          efforts: [
            { id: "e1", name: "Effort" },
            { id: "e2", name: "E2", description: "desc" },
            { id: "e3", name: "E3" },
            { id: "e5", name: "e5" },
          ],
        },
        { provider: "p1", model: "m2", label: "Provider One · Model Two", efforts: [] },
        { provider: "p2", model: "m3", label: "p2 · m3", efforts: [] },
      ],
    );
  });

  it("parseModelCatalogResponse：失败/畸形返回错误文本", () => {
    assert.deepEqual(parseModelCatalogResponse({ ok: false, error: { message: "boom" } }), {
      ok: false,
      error: "boom",
    });
    assert.deepEqual(parseModelCatalogResponse({ ok: false }), {
      ok: false,
      error: CATALOG_UNAVAILABLE,
    });
    assert.deepEqual(parseModelCatalogResponse({ ok: false, error: { message: "" } }), {
      ok: false,
      error: CATALOG_UNAVAILABLE,
    });
    assert.deepEqual(parseModelCatalogResponse({ ok: false, error: { message: 123 } }), {
      ok: false,
      error: CATALOG_UNAVAILABLE,
    });
    assert.deepEqual(parseModelCatalogResponse({ ok: true, value: { groups: "bad" } }), {
      ok: false,
      error: "model catalog malformed",
    });
    assert.deepEqual(parseModelCatalogResponse(null), {
      ok: false,
      error: CATALOG_UNAVAILABLE,
    });
    assert.deepEqual(
      parseModelCatalogResponse({ ok: true, value: { groups: [], failures: [{ id: "bad" }] } }),
      { ok: false, error: "model catalog providers unavailable" },
    );
    assert.deepEqual(parseModelCatalogResponse({ ok: true, value: { groups: [] } }), {
      ok: true,
      options: [],
      partial: false,
    });
    const partial = parseModelCatalogResponse({
      ok: true,
      value: {
        groups: [{ id: "p", models: [{ id: "m" }] }],
        failures: [{ id: "bad" }],
      },
    });
    assert.equal(partial.ok, true);
    assert.equal(partial.partial, true);
    assert.equal(partial.options.length, 1);
  });

  it("loadModelCatalog：成功、远端缺失、目录缺失、抛错与畸形响应都返回状态", async () => {
    const asked: [string, boolean | undefined][] = [];
    const okState = await loadModelCatalog({
      get: (name, strict) => {
        asked.push([name, strict]);
        return {
          catalog: async () => ({
            ok: true,
            value: { groups: [{ id: "p", models: [{ id: "m" }] }] },
          }),
        };
      },
    });
    assert.deepEqual(asked, [["remote:models", false]]);
    assert.equal(okState.status, "ready");
    assert.equal(okState.partial, undefined);
    assert.equal(okState.options[0]?.label, "p · m");
    const partialState = await loadModelCatalog({
      get: () => ({
        catalog: async () => ({
          ok: true,
          value: {
            groups: [{ id: "p", models: [{ id: "m" }] }],
            failures: [{ id: "bad" }],
          },
        }),
      }),
    });
    assert.equal(partialState.status, "ready");
    assert.equal(partialState.partial, true);
    const getThrows = await loadModelCatalog({
      get: () => {
        throw new Error("get blown");
      },
    });
    assert.deepEqual(getThrows, { status: "error", options: [], error: "get blown" });
    const remoteMissing = await loadModelCatalog({ get: () => 0 });
    assert.equal(remoteMissing.status, "error");
    const modelsMissing = await loadModelCatalog({ get: () => ({}) });
    assert.equal(modelsMissing.status, "error");
    const catalogThrows = await loadModelCatalog({
      get: () => ({
        catalog: async () => {
          throw new Error("catalog down");
        },
      }),
    });
    assert.equal(catalogThrows.status, "error");
    assert.match(catalogThrows.error ?? "", /catalog down/u);
    const badResponse = await loadModelCatalog({
      get: () => ({ catalog: async () => ({ ok: false }) }),
    });
    assert.deepEqual(badResponse, {
      status: "error",
      options: [],
      error: CATALOG_UNAVAILABLE,
    });
  });

  it("effortOptionsFor：专用模型返回自己的强度，未选模型合并去重所有目录强度", () => {
    const options: readonly ModelCatalogOption[] = [
      {
        key: modelSelectionKey("p", "m1"),
        provider: "p",
        model: "m1",
        label: "P · M1",
        efforts: [
          { id: "low", name: "Low" },
          { id: "high", name: "High" },
        ],
      },
      {
        key: modelSelectionKey("p", "m2"),
        provider: "p",
        model: "m2",
        label: "P · M2",
        efforts: [
          { id: "low", name: "Low2" },
          { id: "medium", name: "Medium" },
        ],
      },
      {
        key: modelSelectionKey("p", "m3"),
        provider: "p",
        model: "m3",
        label: "P · M3",
        efforts: [],
      },
    ];
    assert.deepEqual(
      effortOptionsFor(options, "p", "m1").map((effort) => effort.id),
      ["low", "high"],
    );
    assert.deepEqual(effortOptionsFor(options, "p", "missing"), []);
    assert.deepEqual(
      effortOptionsFor(options, "", "").map((effort) => effort.id),
      ["low", "high", "medium"],
    );
    assert.equal(effortOptionsFor(options, "", "")[0]?.name, "Low");
  });
});

// ── 设置卡 store 与组件 ────────────────────────────────────────────────────

describe("settingsStore（设置卡快照投影）", () => {
  beforeEach(domFixtureSetup);

  afterEach(domFixtureTeardown);

  it("按快照身份缓存，投影三字段并忽略非字符串值，订阅直通", () => {
    const scope = makeScope(
      snap({
        revision: 7,
        value: {
          organizeProvider: "p",
          organizeModel: "m",
          organizeReasoningEffort: "low",
          organizeTimeoutMs: 1000,
        },
      }),
    );
    const store = settingsStore(scope);
    const first = store.getSnapshot();
    assert.deepEqual(first, {
      status: "ready",
      writable: true,
      revision: 7,
      organizeProvider: "p",
      organizeModel: "m",
      organizeReasoningEffort: "low",
    });
    assert.equal(store.getSnapshot(), first);
    let notified = 0;
    const unsubscribe = store.subscribe(() => {
      notified += 1;
    });
    scope.commit(
      snap({
        revision: 8,
        value: { organizeProvider: 42, organizeModel: null, organizeReasoningEffort: "high" },
      }),
    );
    assert.equal(notified, 1);
    const second = store.getSnapshot();
    assert.equal(second.organizeProvider, "");
    assert.equal(second.organizeModel, "");
    assert.equal(second.organizeReasoningEffort, "high");
    assert.notEqual(second, first);
    scope.commit(snap({ value: undefined }));
    assert.equal(store.getSnapshot().organizeProvider, "");
    unsubscribe();
    scope.commit(snap({ value: { organizeProvider: "x" } }));
    assert.equal(notified, 2);
  });
});

function testCatalogOptions(): readonly ModelCatalogOption[] {
  const parsed = parseModelCatalogResponse({ ok: true, value: DEFAULT_CATALOG });
  assert.equal(parsed.ok, true);
  return parsed.options;
}

async function pickOption(field: string, label: string): Promise<void> {
  const trigger = buttonByField(field);
  assert.ok(trigger, `下拉 ${field} 存在`);
  await act(async () => {
    trigger.click();
  });
  await flush();
  const option = [...container.querySelectorAll<HTMLButtonElement>("button[role='option']")].find(
    (node) => node.textContent === label,
  );
  assert.ok(option, `选项 ${label} 存在`);
  await act(async () => {
    option.click();
  });
  await flush();
}

async function checkPendingCatalogUnmount(outcome: "resolve" | "reject"): Promise<boolean> {
  const gate = Promise.withResolvers<ModelCatalogState>();
  const loadCatalog = (): Promise<ModelCatalogState> => gate.promise;
  mountAll();
  await mount(React.createElement(SettingsCard, cardProps({ loadCatalog })));
  assert.ok(text().includes(tZh("settingsModelLoading")));
  await unmount();
  if (outcome === "resolve") {
    gate.resolve({ status: "ready", options: [] });
  } else {
    gate.reject(new Error("late failure"));
  }
  await flush();
  return true;
}

async function checkConfigStatusCard(
  status: "loading" | "unavailable",
  key: "settingsLoading" | "settingsUnavailable",
): Promise<boolean> {
  const { ctx } = mountAll(snap({ status, writable: false, value: undefined }));
  await mount(React.createElement(SettingsCard, cardProps()));
  await flush();
  assert.ok(text().includes(tZh(key)));
  const save = buttonByField("save");
  assert.ok(save);
  assert.equal(save.disabled, true);
  await act(async () => {
    handlerOf(save, "onClick")();
  });
  assert.deepEqual(ctx.scope.mutateCalls, []);
  await unmount();
  return true;
}

describe("设置卡（SettingsCard）", () => {
  beforeEach(domFixtureSetup);

  afterEach(domFixtureTeardown);

  it("默认渲染：两下拉、继承文案、目录加载成功、保存撤销禁用", async () => {
    const { ctx } = mountAll(
      snap({ value: { organizeProvider: "", organizeModel: "", organizeReasoningEffort: "" } }),
    );
    await mount(React.createElement(SettingsCard, cardProps()));
    await flush();
    assert.ok(text().includes(tZh("settingsModelTitle")));
    assert.equal(buttonByField("organizeModel")?.textContent, tZh("settingsModelInherit"));
    assert.equal(
      buttonByField("organizeReasoningEffort")?.textContent,
      tZh("settingsEffortInherit"),
    );
    assert.equal(byField("organizeModel")?.dataset["field"], "organizeModel");
    const save = buttonByField("save");
    assert.ok(save);
    assert.equal(save.disabled, true);
    assert.equal(buttonByField("discard")?.disabled, true);
    assert.equal(text().includes(tZh("settingsModelLoading")), false);
    assert.equal(text().includes(tZh("settingsModelLoadFailed")), false);
    assert.equal(text().includes(tZh("settingsModelEmpty")), false);
    assert.deepEqual(ctx.scope.mutateCalls, []);
  });

  it("选择专用模型与强度后一次原子保存；仅改强度/仅改模型只写变更字段", async () => {
    const { ctx } = mountAll(snap({ value: {}, revision: 3 }));
    await mount(React.createElement(SettingsCard, cardProps()));
    await flush();
    await pickOption("organizeModel", MODEL_FAST_LABEL);
    assert.equal(buttonByField("organizeModel")?.textContent, MODEL_FAST_LABEL, "模型选择已暂存");
    await pickOption("organizeReasoningEffort", "High");
    const save = buttonByField("save");
    assert.ok(save);
    assert.equal(save.disabled, false);
    await press(save);
    assert.equal(ctx.scope.mutateCalls.length, 1);
    const [first] = ctx.scope.mutateCalls;
    assert.ok(first);
    assert.equal(first.expectedRevision, 3);
    assert.deepEqual(first.ops, [
      { op: "set", path: ["organizeProvider"], value: "prov-a" },
      { op: "set", path: ["organizeModel"], value: MODEL_FAST },
      { op: "set", path: ["organizeReasoningEffort"], value: "high" },
    ]);
    assert.equal(buttonByField("save")?.disabled, true, "保存后快照回流，表单回到干净态");

    await pickOption("organizeReasoningEffort", "Low");
    await press(buttonByField("save"));
    const [, second] = ctx.scope.mutateCalls;
    assert.ok(second);
    assert.equal(second.expectedRevision, 4);
    assert.deepEqual(second.ops, [{ op: "set", path: ["organizeReasoningEffort"], value: "low" }]);

    await pickOption("organizeModel", MODEL_PRO_LABEL);
    assert.equal(
      buttonByField("organizeReasoningEffort")?.textContent,
      "Low",
      "新模型支持当前强度时保留 draft effort",
    );
    await press(buttonByField("save"));
    const third = ctx.scope.mutateCalls.at(2);
    assert.ok(third);
    assert.deepEqual(third.ops, [
      { op: "set", path: ["organizeProvider"], value: "prov-b" },
      { op: "set", path: ["organizeModel"], value: "model-pro" },
    ]);
  });

  it("切换模型时不支持的强度归零；撤销恢复；provider 变而 model 不变只写 provider", async () => {
    mountAll(
      snap({
        revision: 2,
        value: {
          organizeProvider: "prov-a",
          organizeModel: MODEL_FAST,
          organizeReasoningEffort: "high",
        },
      }),
    );
    await mount(React.createElement(SettingsCard, cardProps()));
    await flush();
    await pickOption("organizeModel", MODEL_PRO_LABEL);
    assert.equal(
      buttonByField("organizeReasoningEffort")?.textContent,
      tZh("settingsEffortInherit"),
      "不支持的强度被清空为跟随模型默认",
    );
    await pickOption("organizeReasoningEffort", "Medium");
    await press(buttonByField("discard"));
    assert.equal(buttonByField("organizeModel")?.textContent, MODEL_FAST_LABEL);
    assert.equal(buttonByField("organizeReasoningEffort")?.textContent, "High");
    assert.equal(buttonByField("save")?.disabled, true);

    await unmount();
    const second = mountAll(
      snap({
        revision: 2,
        value: {
          organizeProvider: "old-prov",
          organizeModel: "model-pro",
          organizeReasoningEffort: "",
        },
      }),
    );
    await mount(React.createElement(SettingsCard, cardProps()));
    await flush();
    await pickOption("organizeModel", MODEL_PRO_LABEL);
    await press(buttonByField("save"));
    const [call] = second.ctx.scope.mutateCalls;
    assert.ok(call);
    assert.deepEqual(call.ops, [{ op: "set", path: ["organizeProvider"], value: "prov-b" }]);
  });

  it("干净表单收到外部快照更新时同步新值", async () => {
    const { ctx } = mountAll(
      snap({
        revision: 2,
        value: { organizeProvider: "", organizeModel: "", organizeReasoningEffort: "" },
      }),
    );
    await mount(React.createElement(SettingsCard, cardProps()));
    await flush();
    await act(async () => {
      ctx.scope.commit(
        snap({
          revision: 3,
          value: {
            organizeProvider: "prov-a",
            organizeModel: MODEL_FAST,
            organizeReasoningEffort: "high",
          },
        }),
      );
    });
    assert.equal(buttonByField("organizeModel")?.textContent, MODEL_FAST_LABEL);
    assert.equal(buttonByField("organizeReasoningEffort")?.textContent, "High");
    assert.equal(buttonByField("save")?.disabled, true);
  });

  it("未知配置值在下拉中回退展示；脏草稿在外部快照更新时保留，撤销回到新基线", async () => {
    const { ctx } = mountAll(
      snap({
        revision: 2,
        value: {
          organizeProvider: "external",
          organizeModel: "custom",
          organizeReasoningEffort: "custom-eff",
        },
      }),
    );
    await mount(React.createElement(SettingsCard, cardProps()));
    await flush();
    assert.equal(buttonByField("organizeModel")?.textContent, "external/custom");
    assert.equal(buttonByField("organizeReasoningEffort")?.textContent, "custom-eff");
    await pickOption("organizeModel", tZh("settingsModelInherit"));
    await act(async () => {
      ctx.scope.commit(
        snap({
          revision: 3,
          value: {
            organizeProvider: "prov-a",
            organizeModel: MODEL_FAST,
            organizeReasoningEffort: "",
          },
        }),
      );
    });
    assert.equal(
      buttonByField("organizeModel")?.textContent,
      tZh("settingsModelInherit"),
      "用户脏草稿不被外部快照覆盖",
    );
    await press(buttonByField("discard"));
    assert.equal(buttonByField("organizeModel")?.textContent, MODEL_FAST_LABEL);
  });

  it("模型目录失败可重试到空目录提示；加载失败也有错误态", async () => {
    const loadCatalog = vi
      .fn<() => Promise<ModelCatalogState>>()
      .mockResolvedValueOnce({ status: "error", options: [] })
      .mockResolvedValueOnce({ status: "ready", options: [] });
    mountAll();
    await mount(React.createElement(SettingsCard, cardProps({ loadCatalog })));
    await flush();
    assert.ok(text().includes(tZh("settingsModelLoadFailed")));
    const retry = container.querySelector<HTMLButtonElement>("button.dpi-settings-retry");
    assert.ok(retry);
    await press(retry);
    assert.equal(loadCatalog.mock.calls.length, 2);
    assert.ok(text().includes(tZh("settingsModelEmpty")));

    const rejecting = vi.fn<() => Promise<ModelCatalogState>>();
    rejecting.mockRejectedValue(new Error("load failed here"));
    await mount(React.createElement(SettingsCard, cardProps({ loadCatalog: rejecting })));
    await flush();
    assert.ok(text().includes(`${tZh("settingsModelLoadFailed")}: load failed here`));
  });

  it("部分模型提供方失败时显示提示，成功目录仍可使用", async () => {
    const loadCatalog = vi
      .fn<() => Promise<ModelCatalogState>>()
      .mockResolvedValue({ status: "ready", options: testCatalogOptions(), partial: true });
    mountAll();
    await mount(React.createElement(SettingsCard, cardProps({ loadCatalog })));
    await flush();
    assert.ok(text().includes(tZh("settingsModelPartial")));
    assert.equal(buttonByField("organizeModel")?.textContent, tZh("settingsModelInherit"));
  });

  it("脏草稿收到外部快照变更时只保留用户改过的字段并 rebase 未触碰字段", async () => {
    const { ctx } = mountAll(
      snap({
        revision: 2,
        value: { organizeProvider: "", organizeModel: "", organizeReasoningEffort: "" },
      }),
    );
    await mount(React.createElement(SettingsCard, cardProps()));
    await flush();
    await pickOption("organizeReasoningEffort", "High");
    await act(async () => {
      ctx.scope.commit(
        snap({
          revision: 3,
          value: {
            organizeProvider: "prov-a",
            organizeModel: MODEL_FAST,
            organizeReasoningEffort: "",
          },
        }),
      );
    });
    assert.equal(buttonByField("organizeModel")?.textContent, MODEL_FAST_LABEL);
    assert.equal(buttonByField("organizeReasoningEffort")?.textContent, "High");
    await press(buttonByField("save"));
    const [call] = ctx.scope.mutateCalls;
    assert.ok(call);
    assert.equal(call.expectedRevision, 3);
    assert.deepEqual(call.ops, [{ op: "set", path: ["organizeReasoningEffort"], value: "high" }]);
  });

  it("模型目录加载中显示 loading；卸载后晚到的成功/失败结果都被忽略", async () => {
    assert.equal(await checkPendingCatalogUnmount("resolve"), true);
    assert.equal(await checkPendingCatalogUnmount("reject"), true);
  });

  it("配置快照 loading / unavailable 显示状态提示，强制点击禁用的保存也早退", async () => {
    assert.equal(await checkConfigStatusCard("loading", "settingsLoading"), true);
    assert.equal(await checkConfigStatusCard("unavailable", "settingsUnavailable"), true);
  });

  it("保存被拒/抛错/重复点击/空改动分支都安全呈现且不误报成功", async () => {
    const { ctx } = mountAll(snap({ value: {}, revision: 3 }));
    await mount(React.createElement(SettingsCard, cardProps()));
    await flush();
    const initialSave = buttonByField("save");
    assert.ok(initialSave);
    await act(async () => {
      handlerOf(initialSave, "onClick")();
    });
    assert.equal(ctx.scope.mutateCalls.length, 0, "无改动时早退");

    await pickOption("organizeModel", MODEL_PRO_LABEL);
    ctx.scope.mutateHandler = async () => false;
    await press(buttonByField("save"));
    assert.ok(text().includes(tZh("settingsSaveRejected")));
    assert.equal(ctx.scope.mutateCalls.length, 1);

    ctx.scope.mutateHandler = async () => {
      throw new Error("write exploded");
    };
    await press(buttonByField("save"));
    assert.ok(text().includes(`${tZh("settingsSaveFailed")}: write exploded`));
    assert.equal(ctx.scope.mutateCalls.length, 2);

    const pending = Promise.withResolvers<boolean>();
    ctx.scope.mutateHandler = () => pending.promise;
    const save = buttonByField("save");
    assert.ok(save);
    await act(async () => {
      save.click();
    });
    assert.equal(ctx.scope.mutateCalls.length, 3);
    const saving = buttonByField("save");
    assert.ok(saving);
    assert.equal(saving.disabled, true);
    assert.equal(textOf(saving), tZh("settingsSaving"));
    await act(async () => {
      handlerOf(saving, "onClick")();
    });
    assert.equal(ctx.scope.mutateCalls.length, 3, "saving 中再次调用直接早退");
    await act(async () => {
      pending.resolve(true);
    });
    await flush();
  });
});

// ── 样式表 ──────────────────────────────────────────────────────────────────

describe("client-styles", () => {
  beforeEach(domFixtureSetup);

  afterEach(domFixtureTeardown);

  it("保留润色按钮与设置卡样式，无模板/菜单/角色 caret 残留", () => {
    assert.match(CARD_STYLES, /\.dpi-btn\{/u);
    assert.match(CARD_STYLES, /\.dpi-spin\{/u);
    assert.match(CARD_STYLES, /\.dpi-wrap\{/u);
    assert.match(CARD_STYLES, /\.dpi-usage-trigger\{/u);
    assert.match(CARD_STYLES, /\.dpi-usage\[open\] \.dpi-usage-panel\{/u);
    assert.match(CARD_STYLES, /\.dpi-settings-feedback\{/u);
    assert.match(CARD_STYLES, /\.dpi-settings-retry\{/u);
    for (const stale of [".dpic-", ".dpi-caret", ".dpi-polish-menu", ".dpi-split"]) {
      assert.equal(CARD_STYLES.includes(stale), false, `不应残留样式: ${stale}`);
    }
  });
});
