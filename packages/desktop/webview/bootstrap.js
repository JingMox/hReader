// Workbench startup wiring, document interaction events, cross-origin auth recovery, and context sync.
const hrd = window.__hrd;

function checkUnauthorizedRecovery() {
  const host = window.location.hostname;
  if (host !== "127.0.0.1" && host !== "localhost") return false;
  if (document.getElementById("hr-root")) return false;
  const text = (document.body && document.body.textContent) || "";
  if (!text.includes("访问凭据")) return false;
  const key = "hrd_reauth_tries_" + String(window.location.port || "0");
  const tries = Number(hrd.readStorage(window.sessionStorage, key) || "0");
  if (tries >= 3) return false;
  hrd.writeStorage(window.sessionStorage, key, String(tries + 1));
  hrd.bridgeNavigate("/reauth");
  return true;
}

function handleDocInput(e) {
  const target = hrd.closestTopBlock(e.target);
  if (!target || !hrd.isSimpleEditableBlock(target)) return;
  hrd.state.activeEditId = target.getAttribute("data-hr-id");
  if (hrd.tryMarkdownPrefix(target)) return;
  hrd.state.editDirty = true;
  hrd.setSaveState("未保存");
  if (hrd.state.saveTimer) clearTimeout(hrd.state.saveTimer);
  hrd.state.saveTimer = setTimeout(() => {
    if (document.contains(target)) hrd.flushBlockSave(target);
  }, 650);
}

async function handleBackspaceOnBlock(e, target) {
  const clean = (target.textContent || "").replace(/\u00a0/g, "").trim();
  if (clean === "" && hrd.contentBlocks().length > 1) {
    e.preventDefault();
    await hrd.deleteBlock(target);
  }
}

async function handleDocKeydown(e) {
  const target = hrd.closestTopBlock(e.target);
  if (!target || !hrd.isSimpleEditableBlock(target)) return;
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    await hrd.insertAfterBlock(target, "<p></p>", null, true);
  } else if (e.key === "Backspace") {
    await handleBackspaceOnBlock(e, target);
  } else if (e.key === "Escape") {
    e.preventDefault();
    if (hrd.state.editDirty) await hrd.flushBlockSave(target);
    target.blur();
  }
}

function wireDocPointerEvents(docEl) {
  docEl.addEventListener("click", (e) => {
    const target = hrd.closestTopBlock(e.target);
    if (!target) return;
    hrd.positionGutter(target);
    if (hrd.isSimpleEditableBlock(target)) {
      hrd.enableBlockEditable(target);
      if (document.activeElement !== target) target.focus();
    }
  });
  docEl.addEventListener("dblclick", (e) => {
    const target = hrd.closestTopBlock(e.target);
    if (!target || hrd.isSimpleEditableBlock(target)) return;
    hrd.openBlockHtmlModal(target);
  });
  docEl.addEventListener("mouseover", (e) => {
    const target = hrd.closestTopBlock(e.target);
    if (!target) return;
    if (hrd.state.gutterTimer) clearTimeout(hrd.state.gutterTimer);
    hrd.positionGutter(target);
  });
  docEl.addEventListener("mouseleave", () => {
    hrd.state.gutterTimer = setTimeout(hrd.hideGutter, 380);
  });
}

function wireDocInteractions(docEl) {
  if (docEl.dataset.hrdWired) return;
  docEl.dataset.hrdWired = "1";
  wireDocPointerEvents(docEl);
  docEl.addEventListener("focusin", (e) => {
    const target = hrd.closestTopBlock(e.target);
    if (!target) return;
    hrd.state.activeEditId = target.getAttribute("data-hr-id");
    hrd.positionGutter(target);
  });
  docEl.addEventListener("focusout", (e) => {
    const target = hrd.closestTopBlock(e.target);
    if (
      target &&
      hrd.state.editDirty &&
      hrd.state.activeEditId === target.getAttribute("data-hr-id")
    ) {
      hrd.flushBlockSave(target);
    }
  });
  docEl.addEventListener("input", handleDocInput);
  docEl.addEventListener("keydown", handleDocKeydown);
  const obs = new MutationObserver(() => {
    hrd.restoreReadingPosition();
    hrd.syncAllEditables();
    hrd.ensureDefaultThemeLoaded();
    hrd.renderStats();
    if (hrd.state.sourceMode) hrd.renderSourcePane();
  });
  obs.observe(docEl, { childList: true, subtree: true });
}

function wireNotesAndTheme() {
  const notesEl = document.getElementById("hr-notes");
  if (notesEl && !notesEl.dataset.hrdWired) {
    notesEl.dataset.hrdWired = "1";
    const nObs = new MutationObserver(() => {
      hrd.enhanceAnnotationCards();
      const editorOpen = document
        .getElementById("hr-note-editor")
        ?.classList.contains("sidenote-editor--open");
      const diffOpen = document.getElementById("hr-diff")?.classList.contains("diff--open");
      const errTxt = (document.getElementById("hr-note-error")?.textContent || "").trim();
      if (editorOpen || diffOpen || errTxt) hrd.openNotesDrawer(true);
    });
    nObs.observe(notesEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class"],
    });
  }
  const themeSel = document.getElementById("hr-theme-select");
  if (themeSel && !themeSel.dataset.hrdWired) {
    themeSel.dataset.hrdWired = "1";
    themeSel.addEventListener("change", () => {
      hrd
        .persistStyle(themeSel.value)
        .catch((err) => hrd.showToast("写入主题失败：" + err.message, true));
    });
  }
}

function wireGlobalListeners() {
  if (document.body.dataset.hrdGlobalWired) return;
  document.body.dataset.hrdGlobalWired = "1";
  document.addEventListener("click", () => {
    hrd.closeFloatMenu();
    hrd.scheduleHideStatusbar();
  });
  window.addEventListener("mouseup", () => setTimeout(hrd.updateSelectionPopover, 20));
  window.addEventListener(
    "mousemove",
    (e) => {
      if (e.clientY >= window.innerHeight - 24) hrd.showStatusbar();
    },
    { passive: true },
  );
  window.addEventListener(
    "wheel",
    (e) => {
      const t = e.target;
      if (!(t instanceof Element) || !t.closest("#hr-statusbar")) return;
      const canvas = document.getElementById("hr-canvas");
      if (canvas) canvas.scrollBy(0, e.deltaY);
    },
    { passive: true },
  );
  wireReadingPosition();
}

// The canvas is the only scroll surface this page owns. Framed documents
// (foreign + normalizable, `#hr-root[data-hr-doc="framed"]`) scroll inside an
// opaque iframe instead — positions there are neither readable nor ours to
// track, so the gate below skips them entirely.
const POS_PREFIX = "hrd_pos_";
const POS_LIMIT = 500;

function posNow() {
  const fn = window.__hrdPosNow;
  return typeof fn === "function" ? fn() : Date.now();
}

// Injectable one-shot scheduler: tests pass `window.__hrdPosSchedule` a
// (run, ms) => cancel fake so debounce assertions never sleep.
function posSchedule(run, ms) {
  const fn = window.__hrdPosSchedule;
  if (typeof fn === "function") return fn(run, ms);
  const id = window.setTimeout(run, ms);
  return () => window.clearTimeout(id);
}

// The framed marker is unreliable at save time: mountForeign sets
// data-hr-doc late (async boot) and destroy clears it early, so both the
// visibilitychange→hidden window (~80ms after commit) and the post-teardown
// pagehide see a marker-less DOM. The classification is therefore snapshotted
// only at commit moments — this function — and every gate reads the snapshot,
// never the live DOM. Positive managed evidence is `#hr-doc` holding rendered
// elements: the framed shell never paints there and an error page's
// textContent is not a render.
function snapshotDocClass() {
  const root = document.getElementById("hr-root");
  if (!root) return;
  const docId = hrd.currentDocId();
  if (root.getAttribute("data-hr-doc") === "framed") {
    hrd.state.posManagedDoc = "";
    // Defensive cleanup: a key written before this doc was known framed is
    // stale — delete it at mount-commit.
    if (docId) hrd.removeStorage(window.localStorage, positionKey(docId));
    return;
  }
  const docEl = document.getElementById("hr-doc");
  if (docEl && docEl.children.length > 0 && docId) {
    hrd.state.posManagedDoc = docId;
  }
}

function positionDocId() {
  const docId = hrd.currentDocId();
  if (!docId || hrd.state.posManagedDoc !== docId) return "";
  return docId;
}

function positionKey(docId) {
  return POS_PREFIX + String(hrd.state.ctx.workspace || "default") + "_" + docId;
}

function readPositionEntry(docId) {
  const raw = hrd.readStorage(window.localStorage, positionKey(docId));
  if (!raw) return null;
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.y !== "number" || !Number.isFinite(entry.y) || entry.y < 0) return null;
  if (typeof entry.h !== "number" || !Number.isFinite(entry.h) || entry.h <= 0) return null;
  return entry;
}

// The cap index is rebuilt structurally from the key prefix on every save —
// no side table that could drift from real storage. Entries whose `at` cannot
// be read sort as 0, i.e. oldest, so corrupt payloads age out first.
function positionEntries() {
  const storage = window.localStorage;
  const out = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (typeof key !== "string" || !key.startsWith(POS_PREFIX)) continue;
      let at = 0;
      try {
        const parsed = JSON.parse(storage.getItem(key) || "");
        if (parsed && typeof parsed === "object" && Number.isFinite(parsed.at)) {
          at = parsed.at;
        }
      } catch {
        at = 0;
      }
      out.push({ key, at });
    }
  } catch {
    return [];
  }
  return out;
}

function capPositionEntries() {
  const entries = positionEntries();
  const overflow = entries.length - POS_LIMIT;
  if (overflow <= 0) return;
  entries.sort((a, b) => a.at - b.at);
  for (let i = 0; i < overflow; i += 1) {
    hrd.removeStorage(window.localStorage, entries[i].key);
  }
}

function saveReadingPosition() {
  if (hrd.state.posSaveCancel) {
    hrd.state.posSaveCancel();
    hrd.state.posSaveCancel = null;
  }
  const docId = positionDocId();
  const canvas = document.getElementById("hr-canvas");
  if (!docId || !canvas) return;
  hrd.writeStorage(
    window.localStorage,
    positionKey(docId),
    JSON.stringify({ y: canvas.scrollTop, h: canvas.scrollHeight, at: posNow() }),
  );
  capPositionEntries();
}

function schedulePositionSave() {
  if (hrd.state.posSaveCancel) {
    hrd.state.posSaveCancel();
    hrd.state.posSaveCancel = null;
  }
  const cancel = posSchedule(() => {
    hrd.state.posSaveCancel = null;
    saveReadingPosition();
  }, 300);
  hrd.state.posSaveCancel = typeof cancel === "function" ? cancel : null;
}

// One restore attempt per document per page load: the call runs when the
// document host first holds rendered blocks — earlier invocations (empty
// #hr-doc) return without consuming the attempt.
function restoreReadingPosition() {
  snapshotDocClass();
  const docId = positionDocId();
  if (!docId || hrd.state.posRestoredDoc === docId) return;
  const docEl = document.getElementById("hr-doc");
  const canvas = document.getElementById("hr-canvas");
  if (!docEl || !canvas || docEl.children.length === 0) return;
  hrd.state.posRestoredDoc = docId;
  const saved = readPositionEntry(docId);
  if (!saved) return;
  const scrollHeight = canvas.scrollHeight;
  const maxTop = Math.max(0, scrollHeight - canvas.clientHeight);
  const scaled =
    scrollHeight === saved.h ? saved.y : Math.round((saved.y * scrollHeight) / saved.h);
  canvas.scrollTop = Math.min(Math.max(scaled, 0), maxTop);
}

function wireReadingPosition() {
  const canvas = document.getElementById("hr-canvas");
  if (canvas && !canvas.dataset.hrdPosWired) {
    canvas.dataset.hrdPosWired = "1";
    canvas.addEventListener("scroll", schedulePositionSave, { passive: true });
  }
  // The framed shell announces itself by writing data-hr-doc — catching that
  // attribute flip is the framed-commit signal (set and clear both flow through
  // here). The initial call covers mounts that completed before wiring.
  const root = document.getElementById("hr-root");
  if (root && !root.dataset.hrdPosObserved) {
    root.dataset.hrdPosObserved = "1";
    const classObs = new MutationObserver(snapshotDocClass);
    classObs.observe(root, { attributes: true, attributeFilter: ["data-hr-doc"] });
    snapshotDocClass();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") saveReadingPosition();
  });
  window.addEventListener("pagehide", () => {
    saveReadingPosition();
    // The snapshot is scoped to this load: clear it so nothing outlives teardown.
    hrd.state.posManagedDoc = "";
    hrd.state.posRestoredDoc = "";
  });
}

function setupWorkbench() {
  if (checkUnauthorizedRecovery()) return;
  if (!document.getElementById("hr-root")) {
    hrd.ensureFallbackDragStrip();
    setTimeout(setupWorkbench, 40);
    return;
  }
  document.getElementById("hrd-fallback-drag")?.remove();
  if (hrd.readStorage(window.sessionStorage, "hrd_auto_outline") === "1") {
    hrd.removeStorage(window.sessionStorage, "hrd_auto_outline");
    hrd.state.activeSidebarTab = "toc";
  }
  if (hrd.isEmptyMode()) hrd.state.activeSidebarTab = "files";
  hrd.injectStyles();
  hrd.applyPrefs();
  hrd.ensureDefaultThemeLoaded();
  hrd.ensureOverlayTitlebar();
  hrd.buildSidebarEnhancements();
  hrd.buildNotesDrawerChrome();
  hrd.buildStatusbarEnhancements();
  hrd.wireImmersiveSync();
  hrd.ensureGutter();
  hrd.ensureSelectionPopover();
  hrd.updateDocBadge();
  hrd.renderEmptyState();
  hrd.syncAllEditables();
  hrd.renderStats();
  hrd.enhanceAnnotationCards();
  const docEl = document.getElementById("hr-doc");
  if (docEl) wireDocInteractions(docEl);
  wireNotesAndTheme();
  wireGlobalListeners();
  hrd.restoreReadingPosition();
}

function redirectIfDocMismatched(nextCtx) {
  const urlDoc = new URLSearchParams(window.location.search).get("doc");
  const syncKey = "hrd_doc_sync_" + window.location.port + "_" + String(nextCtx.docId || "");
  if (
    !nextCtx.docId ||
    !urlDoc ||
    urlDoc === nextCtx.docId ||
    hrd.readStorage(window.sessionStorage, syncKey)
  ) {
    return false;
  }
  hrd.writeStorage(window.sessionStorage, syncKey, "1");
  window.location.replace("/?doc=" + encodeURIComponent(nextCtx.docId));
  return true;
}

function applySyncedContext(nextCtx) {
  hrd.state.ctx = nextCtx;
  window.__HR_DESKTOP_CTX__ = nextCtx;
  hrd.applyPrefs();
  if (hrd.isEmptyMode()) {
    hrd.setSidebarMode("files");
    hrd.renderEmptyState();
  } else {
    hrd.renderSidebarHeader();
    const search = document.getElementById("hr-search");
    hrd.renderFilesPanel(search ? search.value : "");
  }
  hrd.updateDocBadge();
  const themeModalSel = document.getElementById("hrd-set-uitheme");
  if (themeModalSel) themeModalSel.innerHTML = hrd.buildUiThemeOptionsHtml();
}

window.__hrDesktopSync = (nextCtx) => {
  if (checkUnauthorizedRecovery()) return;
  setupWorkbench();
  if (!nextCtx || typeof nextCtx !== "object") return;
  if (redirectIfDocMismatched(nextCtx)) return;
  applySyncedContext(nextCtx);
};

// Rust pushes `hr template list --json` results and default-template changes
// through eval; both land on state and only re-render widgets that exist.
window.__hrTemplateResult = (payload) => {
  hrd.applyTemplateResult(payload);
};

// Rust pushes `hr install-browser-host --status --json` results through eval;
// state owns them and only re-renders the settings section if it exists.
window.__hrBrowserHostStatus = (payload) => {
  hrd.applyBrowserHostStatus(payload);
};

window.__hrDefaultTemplate = (id) => {
  const next = { ...(hrd.state.ctx || {}), defaultTemplate: id || null };
  hrd.state.ctx = next;
  window.__HR_DESKTOP_CTX__ = next;
  if (hrd.renderTemplateUi) hrd.renderTemplateUi();
};

hrd.state.posSaveCancel = null;
hrd.state.posRestoredDoc = "";
hrd.state.posManagedDoc = "";

Object.assign(hrd, {
  saveReadingPosition,
  schedulePositionSave,
  restoreReadingPosition,
  wireReadingPosition,
  snapshotDocClass,
});

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", setupWorkbench);
} else {
  setupWorkbench();
}
window.addEventListener("load", setupWorkbench);
