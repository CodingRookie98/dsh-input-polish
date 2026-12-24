// src/settings-card.ts —— 插件详情页的润色模型/推理强度设置卡。
//
// 公开配置仍走官方 ConfigForm（`configForms.get(NS)`）与 Host Config schema；本文件只
// 负责把三个可变字符串字段映射成两个下拉：模型（可选专用模型）与推理强度（可选覆盖）。
// 保存用一次带 revision 的原子 mutate，provider/model 不会出现半写入。模型目录通过
// remote.models.catalog() 读取，加载失败时仍可把模型恢复为「跟随当前会话」。
import { createElement, useEffect, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { ConfigForm, ConfigFormSnapshot } from "@deepseek-ai/dsh-client-ui-settings/client";
// 仅类型导入：合并 `plugins.bundle.config` 的 SlotMap 声明，不把这个包打进运行时。
import type { PluginConfigViewProps } from "@deepseek-ai/dsh-client-ui-plugin-manager/client";
import {
  CardForm,
  FieldTwoCol,
  SaveBar,
  Section,
  SelectField,
  errorText,
  isRecord,
} from "@jayyuen66/dsh-plugin-shared/client";
import type { SelectOption } from "@jayyuen66/dsh-plugin-shared/client";
import {
  effortOptionsFor,
  loadModelCatalog,
  modelSelectionKey,
  parseModelSelectionKey,
} from "./model-catalog.ts";
import type { ModelCatalogOption, ModelCatalogState, ModelEffortOption } from "./model-catalog.ts";
import type { Translate } from "./ui-messages.ts";

export type SettingsForm = ConfigForm<Record<string, unknown>>;
export type SettingsOp = Parameters<SettingsForm["mutate"]>[0][number];

/** 设置卡从 ConfigForm 快照投影出的界面状态。 */
export interface SettingsSnapshot {
  readonly status: ConfigFormSnapshot<Record<string, unknown>>["status"];
  readonly writable: boolean;
  readonly revision: number | undefined;
  readonly organizeProvider: string;
  readonly organizeModel: string;
  readonly organizeReasoningEffort: string;
}

export interface SettingsStore {
  readonly getSnapshot: () => SettingsSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
}

interface SettingsDraft {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort: string;
}

type CatalogView = { readonly status: "loading" } | ModelCatalogState;

function stringFieldOf(value: unknown, field: string): string {
  const record = isRecord(value) ? value : {};
  const raw = record[field];
  return typeof raw === "string" ? raw : "";
}

/** 与 organizeStore 同构的按快照身份缓存投影：getSnapshot 必须稳定以免 useSyncExternalStore 循环。 */
export function settingsStore(scope: SettingsForm): SettingsStore {
  let cachedRaw: ConfigFormSnapshot<Record<string, unknown>> | null = null;
  let cachedView: SettingsSnapshot = {
    status: "loading",
    writable: false,
    revision: undefined,
    organizeProvider: "",
    organizeModel: "",
    organizeReasoningEffort: "",
  };
  return {
    getSnapshot() {
      const snapshot = scope.getSnapshot();
      if (snapshot === cachedRaw) {
        return cachedView;
      }
      cachedRaw = snapshot;
      cachedView = {
        status: snapshot.status,
        writable: snapshot.writable,
        revision: snapshot.revision,
        organizeProvider: stringFieldOf(snapshot.value, "organizeProvider"),
        organizeModel: stringFieldOf(snapshot.value, "organizeModel"),
        organizeReasoningEffort: stringFieldOf(snapshot.value, "organizeReasoningEffort"),
      };
      return cachedView;
    },
    subscribe: (listener) => scope.subscribe(listener),
  };
}

function draftOf(snapshot: SettingsSnapshot): SettingsDraft {
  return {
    provider: snapshot.organizeProvider,
    model: snapshot.organizeModel,
    reasoningEffort: snapshot.organizeReasoningEffort,
  };
}

function sameDraft(left: SettingsDraft, right: SettingsDraft): boolean {
  return (
    left.provider === right.provider &&
    left.model === right.model &&
    left.reasoningEffort === right.reasoningEffort
  );
}

function opsForDraft(draft: SettingsDraft, base: SettingsDraft): SettingsOp[] {
  const ops: SettingsOp[] = [];
  if (draft.provider !== base.provider) {
    ops.push({ op: "set", path: ["organizeProvider"], value: draft.provider });
  }
  if (draft.model !== base.model) {
    ops.push({ op: "set", path: ["organizeModel"], value: draft.model });
  }
  if (draft.reasoningEffort !== base.reasoningEffort) {
    ops.push({ op: "set", path: ["organizeReasoningEffort"], value: draft.reasoningEffort });
  }
  return ops;
}

function statusHintOf(t: Translate, status: SettingsSnapshot["status"]): string {
  if (status === "loading") {
    return t("settingsLoading");
  }
  if (status === "unavailable") {
    return t("settingsUnavailable");
  }
  return "";
}

/** 用户改过的字段保留草稿值，未改过的字段跟随新的外部快照基线。 */
function rebaseDraft(
  previous: SettingsDraft,
  oldBase: SettingsDraft,
  next: SettingsDraft,
): SettingsDraft {
  return {
    provider: previous.provider === oldBase.provider ? next.provider : previous.provider,
    model: previous.model === oldBase.model ? next.model : previous.model,
    reasoningEffort:
      previous.reasoningEffort === oldBase.reasoningEffort
        ? next.reasoningEffort
        : previous.reasoningEffort,
  };
}

function useSettingsDraft(snapshot: SettingsSnapshot): {
  readonly base: SettingsDraft;
  readonly draft: SettingsDraft;
  readonly setDraft: Dispatch<SetStateAction<SettingsDraft>>;
  readonly dirty: boolean;
} {
  const [base, setBase] = useState<SettingsDraft>(() => draftOf(snapshot));
  const [draft, setDraft] = useState<SettingsDraft>(() => draftOf(snapshot));
  useEffect(() => {
    const next = draftOf(snapshot);
    if (!sameDraft(base, next)) {
      setBase(next);
      setDraft((previous) => rebaseDraft(previous, base, next));
    }
  }, [snapshot, base]);
  return { base, draft, setDraft, dirty: !sameDraft(draft, base) };
}

async function catalogStateOf(
  loadCatalog: () => Promise<ModelCatalogState>,
): Promise<ModelCatalogState> {
  try {
    return await loadCatalog();
  } catch (error: unknown) {
    return { status: "error", options: [], error: errorText(error) };
  }
}

function useCatalogState(loadCatalog: () => Promise<ModelCatalogState>): {
  readonly catalog: CatalogView;
  readonly retry: () => void;
} {
  const [catalog, setCatalog] = useState<CatalogView>({ status: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    const lifecycle = { active: true };
    setCatalog({ status: "loading" });
    void (async () => {
      const state = await catalogStateOf(loadCatalog);
      if (lifecycle.active) {
        setCatalog(state);
      }
    })();
    return () => {
      lifecycle.active = false;
    };
  }, [loadCatalog, reloadKey]);
  return {
    catalog,
    retry: () => {
      setReloadKey((key) => key + 1);
    },
  };
}

function modelOptionsOf(
  t: Translate,
  options: readonly ModelCatalogOption[],
  draft: SettingsDraft,
): SelectOption[] {
  const result: SelectOption[] = [{ value: "", label: t("settingsModelInherit") }];
  for (const option of options) {
    result.push({ value: option.key, label: option.label });
  }
  const currentKey = modelSelectionKey(draft.provider, draft.model);
  if (
    (draft.provider !== "" || draft.model !== "") &&
    !options.some((option) => option.key === currentKey)
  ) {
    result.push({ value: currentKey, label: `${draft.provider}/${draft.model}` });
  }
  return result;
}

function effortChoicesOf(
  t: Translate,
  efforts: readonly ModelEffortOption[],
  current: string,
): SelectOption[] {
  const result: SelectOption[] = [{ value: "", label: t("settingsEffortInherit") }];
  let matched = current === "";
  for (const effort of efforts) {
    result.push({ value: effort.id, label: effort.name });
    if (effort.id === current) {
      matched = true;
    }
  }
  if (!matched) {
    result.push({ value: current, label: current });
  }
  return result;
}

function catalogFeedbackOf(
  t: Translate,
  catalog: CatalogView,
  saving: boolean,
  onRetry: () => void,
): ReactNode {
  if (catalog.status === "loading") {
    return createElement("p", { className: "dsu-hint", role: "status" }, t("settingsModelLoading"));
  }
  if (catalog.status === "error") {
    const messageText =
      catalog.error === undefined
        ? t("settingsModelLoadFailed")
        : `${t("settingsModelLoadFailed")}: ${catalog.error}`;
    const message = createElement(
      "p",
      { className: "dpi-settings-error", role: "alert" },
      messageText,
    );
    const retry = createElement(
      "button",
      { type: "button", className: "dpi-settings-retry", disabled: saving, onClick: onRetry },
      t("settingsModelRetry"),
    );
    return createElement("div", { className: "dpi-settings-feedback" }, message, retry);
  }
  if (catalog.options.length === 0) {
    return createElement("p", { className: "dsu-hint" }, t("settingsModelEmpty"));
  }
  if (catalog.partial === true) {
    return createElement("p", { className: "dsu-hint", role: "status" }, t("settingsModelPartial"));
  }
  return null;
}

export interface SettingsCardProps {
  /** 宿主页视图位；bundle 配置只派发 page。 */
  readonly view?: PluginConfigViewProps["view"];
  readonly t: Translate;
  readonly useCard: <TResult>(selector: (snap: SettingsSnapshot) => TResult) => TResult;
  readonly mutate: (ops: readonly SettingsOp[], expectedRevision?: number) => Promise<boolean>;
  readonly loadCatalog: () => Promise<ModelCatalogState>;
}

export function SettingsCard(props: SettingsCardProps): ReactNode {
  const { t, loadCatalog, mutate } = props;
  const snapshot = props.useCard((state) => state);
  const { base, draft, setDraft, dirty } = useSettingsDraft(snapshot);
  const { catalog, retry } = useCatalogState(loadCatalog);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const catalogOptions = catalog.status === "ready" ? catalog.options : [];
  const editable = snapshot.status === "ready" && snapshot.writable;
  const efforts = effortOptionsFor(catalogOptions, draft.provider, draft.model);
  const modelOptions = modelOptionsOf(t, catalogOptions, draft);
  const effortChoices = effortChoicesOf(t, efforts, draft.reasoningEffort);

  function changeModel(value: string): void {
    const next = parseModelSelectionKey(value);
    const nextEfforts = effortOptionsFor(catalogOptions, next.provider, next.model);
    const keepEffort =
      draft.reasoningEffort === "" ||
      nextEfforts.some((effort) => effort.id === draft.reasoningEffort);
    setDraft({
      provider: next.provider,
      model: next.model,
      reasoningEffort: keepEffort ? draft.reasoningEffort : "",
    });
    setSaveError("");
  }

  function changeEffort(value: string): void {
    setDraft((previous) => ({ ...previous, reasoningEffort: value }));
    setSaveError("");
  }

  function discard(): void {
    setDraft(base);
    setSaveError("");
  }

  async function save(): Promise<void> {
    const ops = opsForDraft(draft, base);
    if (!editable || saving || ops.length === 0) {
      return;
    }
    setSaving(true);
    setSaveError("");
    try {
      const accepted = await mutate(ops, snapshot.revision);
      if (!accepted) {
        setSaveError(t("settingsSaveRejected"));
      }
    } catch (error: unknown) {
      setSaveError(`${t("settingsSaveFailed")}: ${errorText(error)}`);
    } finally {
      setSaving(false);
    }
  }

  const modelKey =
    draft.provider === "" && draft.model === ""
      ? ""
      : modelSelectionKey(draft.provider, draft.model);
  const statusHint = statusHintOf(t, snapshot.status);
  const statusNode =
    statusHint === "" ? null : createElement("p", { className: "dsu-hint" }, statusHint);
  const modelSelect = createElement(SelectField, {
    label: t("settingsModelLabel"),
    field: "organizeModel",
    value: modelKey,
    options: modelOptions,
    disabled: !editable || saving,
    onChange: changeModel,
  });
  const effortSelect = createElement(SelectField, {
    label: t("settingsEffortLabel"),
    hint: t("settingsEffortHint"),
    field: "organizeReasoningEffort",
    value: draft.reasoningEffort,
    options: effortChoices,
    disabled: !editable || saving,
    onChange: changeEffort,
  });
  const section = createElement(
    Section,
    { title: t("settingsModelTitle"), hint: t("settingsModelHint") },
    createElement(FieldTwoCol, null, modelSelect, effortSelect),
    catalogFeedbackOf(t, catalog, saving, retry),
  );
  const saveBar = createElement(SaveBar, {
    dirty,
    busy: saving,
    writable: editable,
    error: saveError === "" ? null : saveError,
    saveLabel: t("settingsSave"),
    savingLabel: t("settingsSaving"),
    revertLabel: t("settingsRevert"),
    dirtyLabel: t("settingsDirty"),
    cleanLabel: t("settingsClean"),
    readOnlyLabel: t("settingsReadOnly"),
    onSave: () => {
      void save();
    },
    onDiscard: discard,
  });
  return createElement(CardForm, null, statusNode, section, saveBar);
}

/** 供外层注入：读一次目录并归一；组件只消费返回的 ModelCatalogState。 */
export function createModelCatalogLoader(
  host: Parameters<typeof loadModelCatalog>[0],
): () => Promise<ModelCatalogState> {
  return () => loadModelCatalog(host);
}
