// This layer: everything the extension does, expressed against the injected
// ExtensionApi — host messaging (hello/listTargets/capture), the
// serialize→fetch→gate→send capture flow, target flattening, and the popup's
// state machine. No chrome.* token lives here; tests drive a fake ExtensionApi
// whose replies mirror the real host.

import { processResources, toBase64, type PipelineDeps } from "./assets";
import { checkCaptureSize, type CaptureMessage } from "./gate";
import { unsafeOutputReason } from "./safety";
import type { ExtensionApi } from "./api";

export const HOST_NAME = "app.hreader.capture";
export const PROTOCOL_VERSION = 1;

// ---- host-facing shapes (self-contained mirrors of the host protocol) ----

export interface HostDir {
  readonly name: string;
  readonly path: string;
  readonly children?: readonly HostDir[];
  /** Absent = selectable (the field arrived in a later protocol revision). */
  readonly selectable?: boolean;
}

export interface HostWorkspace {
  readonly id: string;
  readonly label: string;
  readonly dirs: readonly HostDir[];
}

export interface Failure {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export type CaptureOutcome =
  { readonly ok: true; readonly path: string; readonly skipped: number } | Failure;

const failure = (code: string, message: string): Failure => ({ ok: false, code, message });

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Chrome names the two host-installation problems in the rejection text; both mean "host missing". */
const HOST_MISSING = /not found|forbidden|not installed/iu;

const sendHost = async (
  api: ExtensionApi,
  message: unknown,
): Promise<{ readonly ok: true; readonly reply: unknown } | Failure> => {
  try {
    return { ok: true, reply: await api.sendNativeMessage(HOST_NAME, message) };
  } catch (error: unknown) {
    const text = error instanceof Error ? error.message : String(error);
    return HOST_MISSING.test(text) ? failure("host_missing", text) : failure("host_failed", text);
  }
};

/** hello handshake: transport failure passes through, a foreign protocol version is its own error. */
export const helloHost = async (api: ExtensionApi): Promise<{ readonly ok: true } | Failure> => {
  const sent = await sendHost(api, { type: "hello" });
  if (!sent.ok) return sent;
  const reply = record(sent.reply);
  if (reply?.["ok"] === true && reply["protocol"] === PROTOCOL_VERSION) return { ok: true };
  if (reply?.["ok"] === false) {
    return failure(
      typeof reply["code"] === "string" ? reply["code"] : "host_failed",
      typeof reply["message"] === "string" ? reply["message"] : "",
    );
  }
  return failure("protocol_mismatch", `unexpected protocol reply`);
};

export const listTargets = async (
  api: ExtensionApi,
): Promise<{ readonly ok: true; readonly workspaces: HostWorkspace[] } | Failure> => {
  const sent = await sendHost(api, { type: "listTargets" });
  if (!sent.ok) return sent;
  const reply = record(sent.reply);
  if (reply?.["ok"] === true) {
    const workspaces = Array.isArray(reply["workspaces"])
      ? (reply["workspaces"] as HostWorkspace[])
      : [];
    return { ok: true, workspaces };
  }
  if (reply?.["ok"] === false) {
    return failure(
      typeof reply["code"] === "string" ? reply["code"] : "host_failed",
      typeof reply["message"] === "string" ? reply["message"] : "",
    );
  }
  return failure("host_failed", "malformed listTargets reply");
};

/** One rendered row of the dir picker: flattened depth as leading full-width spaces. */
export interface FlatDir {
  readonly path: string;
  readonly label: string;
  readonly selectable: boolean;
}

export const flattenDirs = (dirs: readonly HostDir[]): FlatDir[] => {
  const out: FlatDir[] = [];
  const walk = (list: readonly HostDir[], depth: number): void => {
    for (const dir of list) {
      out.push({
        path: dir.path,
        label: `${"　".repeat(depth)}${dir.name}`,
        selectable: dir.selectable !== false,
      });
      walk(dir.children ?? [], depth + 1);
    }
  };
  walk(dirs, 0);
  return out;
};

/** The serialize.js completion value, shape-checked before it is trusted. */
const serializeResultOf = (
  value: unknown,
):
  | {
      readonly html: string;
      readonly url: string;
      readonly canvases: Map<string, string>;
    }
  | undefined => {
  const reply = record(value);
  if (
    reply === undefined ||
    typeof reply["html"] !== "string" ||
    typeof reply["url"] !== "string"
  ) {
    return undefined;
  }
  // The table crosses the wire as [id, dataUrl] pairs — JSON-compatible, and
  // the rebuilt Map can never confuse an id with a prototype key.
  const entries: unknown = reply["canvases"];
  if (!Array.isArray(entries)) return undefined;
  const canvases = new Map<string, string>();
  for (const entry of entries) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      typeof entry[1] !== "string"
    ) {
      return undefined;
    }
    canvases.set(entry[0], entry[1]);
  }
  return { html: reply["html"], url: reply["url"], canvases };
};

export interface CaptureInput {
  readonly tabId: number;
  /** Workspace id from the picker; undefined = the host's registered default. */
  readonly workspace?: string;
  readonly dir: string;
  readonly title: string;
}

/**
 * The whole capture: check the host-permission grant, inject the serializer,
 * fetch/land/dedup assets through the pipeline, gate the exact wire size, then
 * send. Every exit is a typed outcome — nothing throws across the boundary.
 */
export const capturePage = async (
  api: ExtensionApi,
  deps: PipelineDeps,
  input: CaptureInput,
): Promise<CaptureOutcome> => {
  const canFetchAll = await api.containsPermissions({ origins: ["<all_urls>"] });
  let serialized: unknown;
  try {
    serialized = await api.executeScript(input.tabId, "serialize.js");
  } catch {
    return failure("unscriptable", "this page cannot be saved");
  }
  const page = serializeResultOf(serialized);
  if (page === undefined) return failure("unscriptable", "this page cannot be saved");
  const processed = await processResources(
    { html: page.html, canvases: page.canvases, pageUrl: page.url },
    { ...deps, canFetchAll },
  );
  // Fail-closed: re-parse the finished bytes before anything reaches the host.
  const unsafe = unsafeOutputReason(processed.html);
  if (unsafe !== undefined) return failure("unsafe_output", unsafe);
  const message: CaptureMessage = {
    type: "capture",
    ...(input.workspace === undefined || input.workspace === ""
      ? {}
      : { workspace: input.workspace }),
    dir: input.dir,
    title: input.title,
    sourceUrl: page.url,
    html: processed.html,
    assets: processed.assets.map((asset) => ({
      path: asset.path,
      mime: asset.mime,
      bytes: toBase64(asset.bytes),
    })),
  };
  const gate = checkCaptureSize(message, processed.html, processed.assets, deps.limits ?? {});
  if (!gate.ok) return failure("too_large", gate.reason);
  const sent = await sendHost(api, message);
  if (!sent.ok) return sent;
  const reply = record(sent.reply);
  if (reply?.["ok"] === true) {
    return {
      ok: true,
      path: typeof reply["path"] === "string" ? reply["path"] : "",
      skipped: processed.skipped.length,
    };
  }
  if (reply?.["ok"] === false) {
    return failure(
      typeof reply["code"] === "string" ? reply["code"] : "host_failed",
      typeof reply["message"] === "string" ? reply["message"] : "",
    );
  }
  return failure("host_failed", "malformed capture reply");
};

// ---- popup <-> worker messages ----

export interface PopupCaptureRequest {
  readonly type: "capture-tab";
  readonly tabId: number;
  readonly workspace?: string;
  readonly dir: string;
  readonly title: string;
}

export const isCaptureRequest = (message: unknown): message is PopupCaptureRequest => {
  const value = record(message);
  return (
    value?.["type"] === "capture-tab" &&
    typeof value["tabId"] === "number" &&
    typeof value["dir"] === "string" &&
    typeof value["title"] === "string" &&
    (value["workspace"] === undefined || typeof value["workspace"] === "string")
  );
};

// ---- popup ----

const STORAGE_KEY = "hreader.lastTarget";

interface StoredTarget {
  readonly workspaceId?: string;
  readonly dir?: string;
}

const storedTargetOf = (items: Record<string, unknown>): StoredTarget | undefined => {
  const value = record(items[STORAGE_KEY]);
  if (value === undefined) return undefined;
  return {
    ...(typeof value["workspaceId"] === "string" ? { workspaceId: value["workspaceId"] } : {}),
    ...(typeof value["dir"] === "string" ? { dir: value["dir"] } : {}),
  };
};

/** The popup's tiny DOM surface — a real Document (or happy-dom's) cast to it. */
export interface PopupElement {
  hidden: boolean;
  disabled: boolean;
  value: string;
  textContent: string | null;
  selectedIndex: number;
  appendChild(node: PopupElement): void;
  replaceChildren(...nodes: PopupElement[]): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  setAttribute(name: string, value: string): void;
}

export interface PopupDocument {
  getElementById(id: string): PopupElement | null;
  createElement(tag: string): PopupElement;
}

const elOf = (doc: PopupDocument, id: string): PopupElement => {
  const el = doc.getElementById(id);
  /* v8 ignore next -- popup.html ships these ids; a missing one is a markup bug, not a runtime case */
  if (el === null) throw new Error(`popup markup missing #${id}`);
  return el;
};

const optionOf = (doc: PopupDocument, value: string, label: string): PopupElement => {
  const option = doc.createElement("option");
  option.value = value;
  option.textContent = label;
  return option;
};

/** Chinese copy for every code the popup can see — host codes, transport codes, pipeline refusals. */
export const copyForCode = (code: string): string => {
  switch (code) {
    case "host_missing":
      return "未检测到 hReader 本机组件";
    case "host_failed":
      return "与 hReader 本机组件通信失败";
    case "protocol_mismatch":
      return "hReader 本机组件版本不兼容，请升级后重试";
    case "unscriptable":
      return "这个页面不能保存";
    case "too_large":
      return "页面或资源超出保存上限";
    case "not_configured":
      return "目标工作区未登记，请先运行 hr install-browser-host --workspace <目录>";
    case "invalid_input":
    case "invalid_payload":
      return "保存参数不合法";
    case "unknown_origin":
      return "本机组件不信任当前扩展来源";
    case "forbidden_content":
      return "页面内容被宿主拒绝保存";
    case "unsafe_output":
      return "页面内容异常，已停止保存（unsafe_output）";
    default:
      return `保存失败（${code}）`;
  }
};

export interface PopupHandle {
  /** Resolved when the initial hello/listTargets/render pass settles. */
  readonly ready: Promise<void>;
  /** The save flow — also what the form's submit listener calls. */
  readonly save: () => Promise<void>;
  /** Settles when the save currently in flight (if any) finishes — the submit path's awaitable tail. */
  readonly flush: () => Promise<void>;
}

/**
 * The popup state machine: hello → targets → remembered/default selection →
 * title prefill → save click. Saves persist the chosen target; every failure
 * lands as Chinese copy in #status.
 */
export const popupMain = (api: ExtensionApi, doc: PopupDocument): PopupHandle => {
  const status = elOf(doc, "status");
  const form = elOf(doc, "form");
  const result = elOf(doc, "result");
  const workspaceSelect = elOf(doc, "workspace");
  const dirSelect = elOf(doc, "dir");
  const titleInput = elOf(doc, "title");

  let workspaces: HostWorkspace[] = [];

  const show = (text: string): void => {
    form.hidden = true;
    result.hidden = true;
    status.hidden = false;
    status.textContent = text;
  };

  const showError = (code: string, message?: string): void => {
    const copy = copyForCode(code);
    show(
      code === "host_missing" || message === undefined || message === ""
        ? copy
        : `${copy}：${message}`,
    );
  };

  const fillDirs = (workspace: HostWorkspace): void => {
    const flat = [{ path: "", label: "根目录", selectable: true }, ...flattenDirs(workspace.dirs)];
    dirSelect.replaceChildren(
      ...flat.map((dir) => {
        const option = optionOf(doc, dir.path, dir.label);
        option.disabled = !dir.selectable;
        return option;
      }),
    );
  };

  const fillWorkspaces = (): void => {
    workspaceSelect.replaceChildren(
      ...workspaces.map((workspace) => optionOf(doc, workspace.id, workspace.label)),
    );
  };

  const selectedWorkspace = (): HostWorkspace | undefined =>
    workspaces.find((workspace) => workspace.id === workspaceSelect.value);

  const applyStoredOrDefault = (stored: StoredTarget | undefined): void => {
    const remembered = workspaces.find((workspace) => workspace.id === stored?.workspaceId);
    const workspace = remembered ?? workspaces[0];
    workspaceSelect.value = workspace?.id ?? "";
    if (workspace !== undefined) fillDirs(workspace);
    const dirStillThere = (dirs: readonly HostDir[], path: string): boolean =>
      dirs.some((dir) => dir.path === path && dir.selectable !== false) ||
      dirs.some((dir) => dirStillThere(dir.children ?? [], path));
    // The remembered dir only applies when the remembered workspace itself
    // survived — a fallback workspace lands on its root.
    const dir =
      remembered !== undefined &&
      stored?.dir !== undefined &&
      dirStillThere(remembered.dirs, stored.dir)
        ? stored.dir
        : "";
    dirSelect.value = dir;
  };

  const save = async (): Promise<void> => {
    const workspace = workspaceSelect.value;
    const dir = dirSelect.value;
    const title = titleInput.value;
    // Best-effort grant inside the click's user gesture; a decline just means
    // the background fetches same-origin assets only.
    await api.requestPermissions({ origins: ["<all_urls>"] }).catch(() => false);
    status.textContent = "保存中…";
    const tabs = await api.queryActiveTab();
    const tabId = tabs[0]?.id;
    if (tabId === undefined) {
      show("这个页面不能保存");
      return;
    }
    let reply: CaptureOutcome;
    try {
      const raw = await api.sendRuntimeMessage({
        type: "capture-tab",
        tabId,
        ...(workspace === "" ? {} : { workspace }),
        dir,
        title,
      });
      const parsed = record(raw);
      reply =
        parsed !== undefined && typeof parsed["ok"] === "boolean"
          ? (raw as CaptureOutcome)
          : failure("host_failed", "empty reply");
    } catch (error: unknown) {
      reply = failure("host_failed", error instanceof Error ? error.message : String(error));
    }
    if (!reply.ok) {
      showError(reply.code, reply.message);
      return;
    }
    await api.storageSet({ [STORAGE_KEY]: { workspaceId: workspace, dir } });
    form.hidden = true;
    status.hidden = true;
    result.hidden = false;
    result.textContent =
      reply.skipped > 0
        ? `已保存到 ${reply.path}（跳过 ${String(reply.skipped)} 个资源）`
        : `已保存到 ${reply.path}`;
  };

  let pendingSave: Promise<void> | undefined;
  form.addEventListener("submit", (event: unknown) => {
    (event as { preventDefault(): void }).preventDefault();
    pendingSave = save().finally(() => {
      pendingSave = undefined;
    });
  });

  workspaceSelect.addEventListener("change", () => {
    const workspace = selectedWorkspace();
    if (workspace !== undefined) fillDirs(workspace);
    dirSelect.value = "";
  });

  const ready = (async (): Promise<void> => {
    const hello = await helloHost(api);
    if (!hello.ok) {
      showError(hello.code, hello.message);
      if (hello.code === "host_missing") {
        const hint = doc.getElementById("install-hint");
        if (hint !== null) {
          hint.hidden = false;
          hint.textContent =
            "请先运行 hr install-browser-host --workspace <目录>，安装后需要重新加载扩展";
        }
      }
      return;
    }
    const targets = await listTargets(api);
    if (!targets.ok) {
      showError(targets.code, targets.message);
      return;
    }
    workspaces = targets.workspaces;
    fillWorkspaces();
    applyStoredOrDefault(storedTargetOf(await api.storageGet(STORAGE_KEY)));
    if (workspaces.length === 0) {
      show("宿主未登记任何工作区，请先运行 hr install-browser-host --workspace <目录>");
      return;
    }
    const tabs = await api.queryActiveTab();
    if (typeof tabs[0]?.title === "string") titleInput.value = tabs[0].title;
    status.hidden = true;
    form.hidden = false;
  })();

  return { ready, save, flush: () => pendingSave ?? Promise.resolve() };
};
