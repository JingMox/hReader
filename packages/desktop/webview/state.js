// Desktop workbench shared state, persisted preferences, network requests, and the native bridge.
const hrd = window.__hrd;

const PREFS_KEY = "hr_desktop_prefs_v3";
const DEFAULT_PREFS = {
  uiTheme: "light",
  bottomBarStyle: "floating",
  fontSize: 17,
  lineHeight: 1.75,
  maxWidth: "740px",
  showBlockIds: false,
  focusMode: false,
  defaultVisual: "atelier-editorial",
  showAllFiles: false,
};

function readStorage(storage, key) {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(storage, key, value) {
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function removeStorage(storage, key) {
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

function migrateLegacyPrefs(rawLegacy) {
  const old = JSON.parse(rawLegacy);
  return {
    ...DEFAULT_PREFS,
    fontSize: old.fontSize || DEFAULT_PREFS.fontSize,
    lineHeight: old.lineHeight || DEFAULT_PREFS.lineHeight,
    maxWidth: old.maxWidth || DEFAULT_PREFS.maxWidth,
    showBlockIds: Boolean(old.showBlockIds),
    focusMode: Boolean(old.focusMode),
    defaultVisual: old.defaultVisual || DEFAULT_PREFS.defaultVisual,
  };
}

function loadPrefs() {
  try {
    const raw = readStorage(window.localStorage, PREFS_KEY);
    if (raw) return { ...DEFAULT_PREFS, ...JSON.parse(raw) };
    const legacy = readStorage(window.localStorage, "hr_desktop_prefs_v2");
    if (legacy) return migrateLegacyPrefs(legacy);
    return { ...DEFAULT_PREFS };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(next) {
  writeStorage(window.localStorage, PREFS_KEY, JSON.stringify(next));
  hrd.state.prefs = next;
  return next;
}

function loadInitialSidebarTab() {
  const savedTab = readStorage(window.sessionStorage, "hrd_sidebar_tab");
  return savedTab === "toc" || savedTab === "files" ? savedTab : "files";
}

hrd.DEFAULT_PREFS = DEFAULT_PREFS;
hrd.state = {
  prefs: loadPrefs(),
  ctx: window.__HR_DESKTOP_CTX__ || {
    workspace: "",
    docId: "",
    files: [],
    tree: [],
    customThemes: [],
    isMacos: false,
  },
  activeSidebarTab: loadInitialSidebarTab(),
  searchOpen: false,
  sourceMode: false,
  notesOpen: false,
  activeEditId: null,
  editDirty: false,
  saveTimer: null,
  saveInFlight: Promise.resolve(),
  gutterBlock: null,
  gutterTimer: null,
  openMenuKind: null,
  sbHideTimer: null,
  toastTimer: null,
  expandedDirs: new Set(),
  lastAutoExpandedDoc: "",
  themeHydrated: false,
  // Latest result pushed by `hr template list`: idle|loading|ready|error.
  templates: { status: "idle", list: [], diagnostics: [], error: "" },
  // Latest result pushed by `hr install-browser-host --status`: idle|loading|ready|error.
  browserHost: {
    status: "idle",
    browsers: {},
    registry: "missing",
    workspaceRegistered: false,
    error: "",
    // "install" | "uninstall" while a bridge mutation is in flight — the
    // status push that follows is the only thing that clears it.
    busy: null,
  },
};

function currentDocId() {
  const q = new URLSearchParams(window.location.search).get("doc");
  if (q) return q;
  if (window.location.pathname.startsWith("/s/")) {
    return decodeURIComponent(window.location.pathname.slice(3));
  }
  return hrd.state.ctx.docId || "";
}

function isEmptyMode() {
  return !currentDocId();
}

function escapeHtmlText(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function workspaceBaseName() {
  const parts = String(hrd.state.ctx.workspace || "")
    .split(/[/\\]/)
    .filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "Vault";
}

function customThemesList() {
  return Array.isArray(hrd.state.ctx.customThemes) ? hrd.state.ctx.customThemes : [];
}

function showToast(msg, isError) {
  let el = document.getElementById("hr-desktop-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "hr-desktop-toast";
    document.body.appendChild(el);
  }
  el.textContent = String(msg);
  el.className = isError ? "show err" : "show";
  if (hrd.state.toastTimer) clearTimeout(hrd.state.toastTimer);
  hrd.state.toastTimer = setTimeout(() => {
    el.className = "";
  }, 2600);
}

function setSaveState(text) {
  const el = document.getElementById("hrd-save-state");
  if (el) el.textContent = text;
}

function parseJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function apiPost(url, payload) {
  const res = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "x-hr-csrf": "1",
    },
    body: JSON.stringify(payload || {}),
  });
  const json = parseJsonSafe(await res.text());
  if (!res.ok) {
    throw new Error(json.message || json.code || "HTTP " + res.status);
  }
  return json;
}

function bridgeNavigate(path) {
  // Leaving the current document for any bridge action: persist its scroll
  // position first. bootstrap.js registers the saver at startup; before that
  // (or on non-reader pages) the optional call is a no-op.
  hrd.saveReadingPosition?.();
  if (path === "/pick-folder") {
    removeStorage(window.sessionStorage, "hrd_sidebar_tab");
    removeStorage(window.sessionStorage, "hrd_auto_outline");
  }
  // The shell only honors bridge navigations carrying the session token: documents/foreign pages cannot forge these native actions.
  const token = encodeURIComponent((hrd.state.ctx && hrd.state.ctx.bridgeToken) || "");
  const sep = path.indexOf("?") >= 0 ? "&" : "?";
  window.location.href = "http://hr-desktop.local" + path + sep + "t=" + token;
}

function requestTemplates() {
  hrd.state.templates.status = "loading";
  hrd.bridgeNavigate("/template-list");
}

function requestBrowserHostStatus() {
  hrd.state.browserHost.status = "loading";
  hrd.bridgeNavigate("/browser-host-status");
}

function applyBrowserHostStatus(payload) {
  const bh = hrd.state.browserHost;
  bh.busy = null;
  if (payload && payload.ok === true && payload.browsers && typeof payload.browsers === "object") {
    bh.status = "ready";
    bh.browsers = payload.browsers;
    bh.registry = typeof payload.registry === "string" ? payload.registry : "missing";
    bh.workspaceRegistered = payload.workspaceRegistered === true;
    bh.error = "";
  } else {
    bh.status = "error";
    bh.browsers = {};
    bh.registry = "missing";
    bh.workspaceRegistered = false;
    bh.error = (payload && payload.message) || "读取浏览器插件状态失败";
  }
  if (hrd.renderBrowserHostUi) hrd.renderBrowserHostUi();
}

function applyTemplateResult(payload) {
  const tpl = hrd.state.templates;
  if (payload && payload.ok === true && Array.isArray(payload.templates)) {
    tpl.status = "ready";
    tpl.list = payload.templates.filter((t) => t && typeof t.id === "string" && t.id);
    tpl.diagnostics = Array.isArray(payload.diagnostics) ? payload.diagnostics : [];
    tpl.error = "";
  } else {
    tpl.status = "error";
    tpl.list = [];
    tpl.diagnostics = [];
    tpl.error = (payload && payload.message) || "hr template list 失败";
  }
  if (hrd.renderTemplateUi) hrd.renderTemplateUi();
}

window.__hrDesktopToast = showToast;

Object.assign(hrd, {
  readStorage,
  writeStorage,
  removeStorage,
  savePrefs,
  currentDocId,
  isEmptyMode,
  escapeHtmlText,
  workspaceBaseName,
  customThemesList,
  showToast,
  setSaveState,
  apiPost,
  bridgeNavigate,
  requestTemplates,
  applyTemplateResult,
  requestBrowserHostStatus,
  applyBrowserHostStatus,
});
