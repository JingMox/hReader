// Left workspace file-tree rendering, directory expand-state persistence, and outline filtering.
const hrd = window.__hrd;

const THUMB_PAGE_SIZE = 1000;
const THUMB_ERROR_TITLE = "缩略图暂时无法生成";
const THUMB_ROOT_LABEL = "根目录";

function treeStorageKey() {
  return "hrd_tree_open_" + String(hrd.state.ctx.workspace || "default");
}

// The list/grid choice rides its own per-workspace key — same shape as
// treeStorageKey() so a workspace switch re-reads the right value.
function treeViewStorageKey() {
  return "hrd_tree_view_" + String(hrd.state.ctx.workspace || "default");
}

// Anything that is not exactly "grid" — including absent and corrupt values —
// falls back to the list view.
function loadTreeView() {
  return hrd.readStorage(window.localStorage, treeViewStorageKey()) === "grid" ? "grid" : "list";
}

function setTreeView(mode) {
  const view = mode === "grid" ? "grid" : "list";
  hrd.writeStorage(window.localStorage, treeViewStorageKey(), view);
  hrd.state.thumbLimit = THUMB_PAGE_SIZE;
  return view;
}

function loadExpandedDirs() {
  try {
    const raw = hrd.readStorage(window.localStorage, treeStorageKey());
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function saveExpandedDirs(set) {
  hrd.writeStorage(window.localStorage, treeStorageKey(), JSON.stringify([...set]));
}

function syncExpandedForActiveDoc() {
  hrd.state.expandedDirs = loadExpandedDirs();
  const active = hrd.currentDocId();
  if (!active || active === hrd.state.lastAutoExpandedDoc) return;
  hrd.state.lastAutoExpandedDoc = active;
  const parts = active.split("/");
  let changed = false;
  for (let i = 1; i < parts.length; i += 1) {
    const prefix = parts.slice(0, i).join("/");
    if (!hrd.state.expandedDirs.has(prefix)) {
      hrd.state.expandedDirs.add(prefix);
      changed = true;
    }
  }
  if (changed) saveExpandedDirs(hrd.state.expandedDirs);
}

function insertPathIntoTree(root, file) {
  const parts = String(file).split("/").filter(Boolean);
  let cursor = root;
  for (let i = 0; i < parts.length; i += 1) {
    const name = parts[i];
    const path = parts.slice(0, i + 1).join("/");
    if (i === parts.length - 1) {
      cursor.push({ name, path, kind: "file", children: [] });
      continue;
    }
    let dir = cursor.find((n) => n.kind === "dir" && n.name === name);
    if (!dir) {
      dir = { name, path, kind: "dir", children: [] };
      cursor.push(dir);
    }
    cursor = dir.children;
  }
}

function workspaceTreeNodes() {
  const { ctx } = hrd.state;
  if (Array.isArray(ctx.tree) && ctx.tree.length > 0) return ctx.tree;
  const files = Array.isArray(ctx.files) ? ctx.files : [];
  const root = [];
  for (const file of files) insertPathIntoTree(root, file);
  return root;
}

// Expansion of a page's asset list is persisted in the same per-workspace set
// as directory expansion. The key carries a NUL byte — a character no file
// name can contain on any OS — so a directory literally named "assets:<path>"
// can never collide with a page's asset state. Every read and write of these
// keys goes through this one function.
function assetToggleKey(path) {
  return "\u0000assets:" + path;
}

// Same ordering as Rust `compare_tree_nodes`: directories first, then
// case-insensitive alpha, then case-sensitive tiebreak.
function compareTreeNodesJs(a, b) {
  const rank = (n) => (n.kind === "dir" ? 0 : 1);
  const rankDiff = rank(a) - rank(b);
  if (rankDiff !== 0) return rankDiff;
  const la = a.name.toLowerCase();
  const lb = b.name.toLowerCase();
  if (la !== lb) return la < lb ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// "Show all files" unfolds the folded tree back into the raw directory
// structure: page-folders become real directories again, and a page's folded
// assets appear right after it as siblings (kept adjacent to their page).
function unfoldNodes(nodes) {
  const out = [];
  for (const node of nodes) {
    if (node.kind === "page-folder") {
      const merged = [...(node.children || []), ...(node.assets || [])].sort(compareTreeNodesJs);
      out.push({
        name: node.name,
        path: node.path,
        kind: "dir",
        children: unfoldNodes(merged),
      });
      continue;
    }
    out.push({ ...node, assets: [], children: unfoldNodes(node.children || []) });
    if (node.kind === "file" && Array.isArray(node.assets) && node.assets.length) {
      out.push(...unfoldNodes(node.assets));
    }
  }
  return out;
}

function nodeMatches(node, q) {
  return (
    node.name.toLowerCase().includes(q) ||
    node.path.toLowerCase().includes(q) ||
    (typeof node.title === "string" && node.title.toLowerCase().includes(q)) ||
    (typeof node.entry === "string" && node.entry.toLowerCase().includes(q))
  );
}

function filterAssetNodes(nodes, q) {
  const matched = [];
  for (const node of nodes) {
    if (node.kind === "dir") {
      const dirHits = node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q);
      const childHits = filterAssetNodes(node.children || [], dirHits ? "" : q);
      if (dirHits || childHits.length > 0) matched.push({ ...node, children: childHits });
    } else if (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q)) {
      matched.push(node);
    }
  }
  return matched;
}

function filterTreeNodes(nodes, q, includeHidden) {
  if (!q) return nodes;
  const matched = [];
  for (const node of nodes) {
    if (node.hidden && !includeHidden) continue;
    if (node.kind === "dir") {
      const dirHits = node.name.toLowerCase().includes(q);
      const childHits = filterTreeNodes(node.children || [], dirHits ? "" : q, includeHidden);
      if (dirHits || childHits.length > 0) matched.push({ ...node, children: childHits });
    } else {
      const selfHits = nodeMatches(node, q);
      const assetHits = filterAssetNodes(node.assets || [], q);
      if (selfHits || assetHits.length > 0) {
        matched.push(assetHits.length > 0 ? { ...node, assets: assetHits } : node);
      }
    }
  }
  return matched;
}

function countTreeStats(nodes) {
  let docs = 0;
  let dirs = 0;
  let files = 0;
  for (const node of nodes) {
    if (node.kind === "dir") {
      dirs += 1;
      const sub = countTreeStats(node.children || []);
      docs += sub.docs;
      dirs += sub.dirs;
      files += sub.files;
    } else if (node.kind === "page-folder") {
      docs += 1;
    } else if (node.hidden) {
      files += 1;
    } else {
      docs += 1;
    }
  }
  return { docs, dirs, files };
}

function renderDirNodeHtml(node, active, forceExpand, showAll) {
  const { escapeHtmlText, ICONS } = hrd;
  const isOpen = forceExpand || hrd.state.expandedDirs.has(node.path);
  const childHtml = renderTreeRowsHtml(node.children || [], active, forceExpand, showAll);
  const chev = isOpen ? ICONS.treeChevDown : ICONS.treeChevRight;
  return `
    <div class="hrd-tree-group">
      <button type="button" class="hrd-tree-row dir" data-hrd-dir="${escapeHtmlText(node.path)}" title="${escapeHtmlText(node.path)}">
        <span class="hrd-tree-chev">${chev}</span>
        <span class="hrd-tree-label">${escapeHtmlText(node.name)}</span>
      </button>
      <div class="hrd-tree-children ${isOpen ? "" : "collapsed"}">${childHtml}</div>
    </div>
  `;
}

function fileRowHtml(node, active) {
  const { escapeHtmlText } = hrd;
  const displayName = node.name.replace(/\.html?$/i, "");
  const isActive = node.path === active;
  return `
    <button type="button" class="hrd-tree-row file ${isActive ? "active" : ""}" data-hrd-file="${escapeHtmlText(node.path)}" title="${escapeHtmlText(node.path)}">
      <span class="hrd-tree-label">${escapeHtmlText(displayName)}</span>
      <span class="hrd-tree-tag">HTML</span>
    </button>
  `;
}

// Non-document row (asset or show-all non-HTML file): click opens it with the
// system default application, never inside the reader.
function renderAssetRowHtml(node) {
  const { escapeHtmlText } = hrd;
  const dot = node.name.lastIndexOf(".");
  const ext = dot > 0 ? node.name.slice(dot + 1) : "";
  return `
    <button type="button" class="hrd-tree-row asset" data-hrd-asset="${escapeHtmlText(node.path)}" title="${escapeHtmlText(node.path)}">
      <span class="hrd-tree-label">${escapeHtmlText(node.name)}</span>
      <span class="hrd-tree-tag">${escapeHtmlText(ext || "FILE")}</span>
    </button>
  `;
}

function renderAssetDirHtml(node, active, forceExpand) {
  const { escapeHtmlText, ICONS } = hrd;
  const isOpen = forceExpand || hrd.state.expandedDirs.has(node.path);
  const childHtml = renderAssetTreeRowsHtml(node.children || [], active, forceExpand);
  const chev = isOpen ? ICONS.treeChevDown : ICONS.treeChevRight;
  return `
    <div class="hrd-tree-group">
      <button type="button" class="hrd-tree-row dir" data-hrd-dir="${escapeHtmlText(node.path)}" title="${escapeHtmlText(node.path)}">
        <span class="hrd-tree-chev">${chev}</span>
        <span class="hrd-tree-label">${escapeHtmlText(node.name)}</span>
      </button>
      <div class="hrd-tree-children ${isOpen ? "" : "collapsed"}">${childHtml}</div>
    </div>
  `;
}

// Asset listings show every entry (they ARE the resource view — hidden flags
// only gate the default tree view, not this one).
function renderAssetTreeRowsHtml(nodes, active, forceExpand) {
  return nodes
    .map((node) =>
      node.kind === "dir"
        ? renderAssetDirHtml(node, active, forceExpand)
        : renderAssetRowHtml(node),
    )
    .join("");
}

// A page row with an assets marker: the chevron button toggles the resource
// list; the row itself still opens the document.
function wrapWithAssets(rowHtml, node, active, forceExpand) {
  const { escapeHtmlText, ICONS } = hrd;
  const assets = Array.isArray(node.assets) ? node.assets : [];
  if (!assets.length) return rowHtml;
  const isOpen = forceExpand || hrd.state.expandedDirs.has(assetToggleKey(node.path));
  const chev = isOpen ? ICONS.treeChevDown : ICONS.treeChevRight;
  return `
    <div class="hrd-tree-group">
      <div class="hrd-tree-pagerow">
        <button type="button" class="hrd-tree-assetbtn" data-hrd-assets="${escapeHtmlText(node.path)}" title="${assets.length} 个资源文件">${chev}</button>
        ${rowHtml}
      </div>
      <div class="hrd-tree-children ${isOpen ? "" : "collapsed"}">${renderAssetTreeRowsHtml(assets, active, forceExpand)}</div>
    </div>
  `;
}

function renderPageFolderHtml(node, active, forceExpand) {
  const { escapeHtmlText, ICONS } = hrd;
  const label = typeof node.title === "string" && node.title ? node.title : node.name;
  const isActive = node.entry === active;
  const row = `
    <button type="button" class="hrd-tree-row file pagefolder ${isActive ? "active" : ""}" data-hrd-file="${escapeHtmlText(node.entry || node.path)}" title="${escapeHtmlText(node.path)}">
      <span class="hrd-tree-pageicon">${ICONS.vault}</span>
      <span class="hrd-tree-label">${escapeHtmlText(label)}</span>
      <span class="hrd-tree-tag">HTML</span>
    </button>
  `;
  return wrapWithAssets(row, node, active, forceExpand);
}

function renderNodeHtml(node, active, forceExpand, showAll) {
  if (node.hidden && !showAll) return "";
  if (node.kind === "dir") return renderDirNodeHtml(node, active, forceExpand, showAll);
  if (node.kind === "page-folder") return renderPageFolderHtml(node, active, forceExpand);
  if (node.hidden) return renderAssetRowHtml(node);
  return wrapWithAssets(fileRowHtml(node, active), node, active, forceExpand);
}

function renderTreeRowsHtml(nodes, active, forceExpand, showAll) {
  return nodes.map((node) => renderNodeHtml(node, active, forceExpand, showAll)).join("");
}

// The thumbnail URL only ever combines the same-origin route and the encoded
// docId: names with `/`, `?`, `#` or markup stay inside the parameter segment.
function thumbUrl(docId, version) {
  const base = "/api/doc/" + encodeURIComponent(docId) + "/thumb";
  return version === undefined ? base : base + "?v=" + encodeURIComponent(String(version));
}

// The scanner never emits internal names (`.hreader/` and other dot-entries are
// skipped); this check is the second line so a contract slip cannot leak a
// thumbnail for tool state.
function isInternalTreePath(path) {
  return String(path).split("/").indexOf(".hreader") >= 0;
}

// DFS over the (filtered) tree yields document entries grouped by their parent
// folder — the same order the list view renders. Groups appear at first use so
// an empty directory never leaves a stray header.
function flattenDocGroups(nodes) {
  const groups = [];
  const byPath = new Map();
  const push = (groupPath, entry) => {
    let group = byPath.get(groupPath);
    if (!group) {
      group = { path: groupPath, docs: [] };
      byPath.set(groupPath, group);
      groups.push(group);
    }
    group.docs.push(entry);
  };
  const walk = (list, groupPath) => {
    for (const node of list) {
      if (!node || node.hidden) continue;
      if (node.kind === "dir") {
        if (isInternalTreePath(node.path)) continue;
        walk(node.children || [], node.path);
        continue;
      }
      const docId =
        node.kind === "page-folder"
          ? String(node.entry || node.path || "")
          : String(node.path || "");
      if (!docId || isInternalTreePath(docId)) continue;
      const label =
        typeof node.title === "string" && node.title
          ? node.title
          : String(node.name || docId).replace(/\.html?$/i, "");
      push(groupPath, { docId, label });
    }
  };
  walk(nodes || [], "");
  return groups;
}

function buildViewBar(view) {
  const bar = document.createElement("div");
  bar.className = "hrd-viewbar";
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "文件树视图");
  for (const opt of [
    ["list", "列表"],
    ["grid", "缩略图"],
  ]) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "hrd-view-btn" + (view === opt[0] ? " active" : "");
    btn.setAttribute("data-hrd-view", opt[0]);
    btn.setAttribute("aria-pressed", view === opt[0] ? "true" : "false");
    btn.textContent = opt[1];
    bar.appendChild(btn);
  }
  return bar;
}

// Cards are pure DOM building — every attacker-controllable string goes in via
// textContent or setAttribute, never through innerHTML.
function buildThumbCard(doc, active) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "hrd-thumb-card" + (doc.docId === active ? " active" : "");
  card.setAttribute("data-hrd-file", doc.docId);
  card.setAttribute("title", doc.docId);

  const media = document.createElement("span");
  media.className = "hrd-thumb-media";
  const ph = document.createElement("span");
  ph.className = "hrd-thumb-ph";
  ph.setAttribute("aria-hidden", "true");
  const img = document.createElement("img");
  img.className = "hrd-thumb-img";
  img.setAttribute("loading", "lazy");
  img.setAttribute("decoding", "async");
  img.setAttribute("alt", "");
  img.setAttribute("src", thumbUrl(doc.docId));
  // The placeholder is aria-hidden, so the failure copy also lands in a
  // visually-hidden span — the only failure signal stays readable to AT.
  const sr = document.createElement("span");
  sr.className = "hrd-thumb-sr";
  img.addEventListener("load", () => {
    media.classList.add("is-ok");
    media.classList.remove("is-err");
    ph.removeAttribute("title");
    sr.textContent = "";
  });
  img.addEventListener("error", () => {
    media.classList.add("is-err");
    media.classList.remove("is-ok");
    ph.setAttribute("title", THUMB_ERROR_TITLE);
    sr.textContent = THUMB_ERROR_TITLE;
  });
  media.appendChild(ph);
  media.appendChild(img);
  media.appendChild(sr);

  const text = document.createElement("span");
  text.className = "hrd-thumb-text";
  const title = document.createElement("span");
  title.className = "hrd-thumb-title";
  title.textContent = doc.label;
  const path = document.createElement("span");
  path.className = "hrd-thumb-path";
  path.textContent = doc.docId;
  // Tag chips land here — textContent only, filled lazily once the card is
  // visible (see fetchCardTags); stays empty while unfetched or on failure.
  const tags = document.createElement("span");
  tags.className = "hrd-thumb-tags";
  text.appendChild(title);
  text.appendChild(path);
  text.appendChild(tags);

  card.appendChild(media);
  card.appendChild(text);
  return card;
}

function renderThumbGrid(scroll, groups, active) {
  const limit = hrd.state.thumbLimit > 0 ? hrd.state.thumbLimit : THUMB_PAGE_SIZE;
  let rendered = 0;
  let remaining = 0;
  const frag = document.createDocumentFragment();
  const cards = [];
  let groupIndex = 0;
  for (const group of groups) {
    if (rendered >= limit) {
      remaining += group.docs.length;
      continue;
    }
    const grid = document.createElement("div");
    grid.className = "hrd-thumb-grid";
    for (const doc of group.docs) {
      if (rendered >= limit) {
        remaining += 1;
        continue;
      }
      const card = buildThumbCard(doc, active);
      cards.push(card);
      grid.appendChild(card);
      rendered += 1;
    }
    const sec = document.createElement("section");
    sec.className = "hrd-thumb-group";
    const head = document.createElement("div");
    head.className = "hrd-thumb-head";
    head.id = "hrd-thumb-head-" + String(groupIndex);
    groupIndex += 1;
    sec.setAttribute("aria-labelledby", head.id);
    head.textContent = group.path === "" ? THUMB_ROOT_LABEL : group.path;
    sec.appendChild(head);
    sec.appendChild(grid);
    frag.appendChild(sec);
  }
  if (rendered === 0) {
    const empty = document.createElement("div");
    empty.className = "hrd-thumb-empty";
    empty.textContent = "当前目录无匹配的 .html 笔记";
    frag.appendChild(empty);
  }
  if (remaining > 0) {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "hrd-thumb-more";
    more.setAttribute("data-hrd-thumb-more", "1");
    more.textContent = "还有 " + remaining + " 个文档";
    frag.appendChild(more);
  }
  scroll.appendChild(frag);
  observeCardTags(cards);
}

// Meta fetches are visibility-gated: `window.__hrdTagObserver` is an injectable
// constructor stand-in (happy-dom's IntersectionObserver never fires); in the
// webview the real IntersectionObserver drives the same entry list.
function observeCardTags(cards) {
  if (hrd.state.thumbTagObs && typeof hrd.state.thumbTagObs.disconnect === "function") {
    hrd.state.thumbTagObs.disconnect();
  }
  hrd.state.thumbTagObs = null;
  const Ctor =
    typeof window.__hrdTagObserver === "function"
      ? window.__hrdTagObserver
      : window.IntersectionObserver;
  if (typeof Ctor !== "function" || cards.length === 0) return;
  const observer = new Ctor((entries) => {
    for (const entry of entries) onCardTagVisible(entry);
  });
  hrd.state.thumbTagObs = observer;
  for (const card of cards) observer.observe(card);
}

function onCardTagVisible(entry) {
  const card = entry && entry.target;
  if (!card || entry.isIntersecting !== true) return;
  const observer = hrd.state.thumbTagObs;
  if (observer && typeof observer.unobserve === "function") observer.unobserve(card);
  if (card.dataset.hrdTagsFetched === "1") return;
  card.dataset.hrdTagsFetched = "1";
  void fetchCardTags(card);
}

// GET /api/doc/<docId>/meta → {tags, sourceUrl, ...}; the docId only ever
// travels inside encodeURIComponent. Any failure resolves to zero chips — the
// card simply shows no tags and no error copy.
async function fetchCardTags(card) {
  const docId = card.getAttribute("data-hrd-file");
  if (!docId) return;
  let tags = [];
  try {
    const res = await fetch("/api/doc/" + encodeURIComponent(docId) + "/meta", {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    if (res && res.ok) {
      const body = JSON.parse(await res.text());
      if (body && Array.isArray(body.tags)) tags = body.tags;
    }
  } catch {
    tags = [];
  }
  renderCardTags(card, tags);
}

function renderCardTags(card, tags) {
  const host = card.querySelector(".hrd-thumb-tags");
  if (!host) return;
  host.textContent = "";
  const list = (Array.isArray(tags) ? tags : []).filter((t) => typeof t === "string" && t !== "");
  for (const tag of list.slice(0, 3)) {
    const chip = document.createElement("span");
    chip.className = "hrd-thumb-tag";
    chip.textContent = tag;
    host.appendChild(chip);
  }
  const extra = list.length - 3;
  if (extra > 0) {
    const more = document.createElement("span");
    more.className = "hrd-thumb-tag hrd-thumb-tag-more";
    more.textContent = "+" + String(extra);
    host.appendChild(more);
  }
}

// A doc.meta frame carries {docId} only: refetch that card's chips when a card
// for it is actually rendered — other cards keep their rows untouched.
function refreshThumbCardTags(docId) {
  const panel = document.getElementById("hr-files-panel");
  if (!panel) return;
  for (const card of panel.querySelectorAll(".hrd-thumb-card")) {
    if (card.getAttribute("data-hrd-file") === docId) void fetchCardTags(card);
  }
}

function loadMoreThumbs(filterText) {
  hrd.state.thumbLimit = (hrd.state.thumbLimit || THUMB_PAGE_SIZE) + THUMB_PAGE_SIZE;
  renderFilesPanel(filterText);
}

// A change frame only re-busts the matching card's image: bumping a per-page
// counter into `?v=` keeps every other card's request untouched.
function refreshThumbCard(docId) {
  const panel = document.getElementById("hr-files-panel");
  if (!panel) return;
  for (const card of panel.querySelectorAll(".hrd-thumb-card")) {
    if (card.getAttribute("data-hrd-file") !== docId) continue;
    const media = card.querySelector(".hrd-thumb-media");
    const img = media && media.querySelector(".hrd-thumb-img");
    if (!img) continue;
    hrd.state.thumbSeq = (hrd.state.thumbSeq || 0) + 1;
    img.setAttribute("src", thumbUrl(docId, hrd.state.thumbSeq));
    media.classList.remove("is-ok", "is-err");
    const ph = media.querySelector(".hrd-thumb-ph");
    if (ph) ph.removeAttribute("title");
    const sr = media.querySelector(".hrd-thumb-sr");
    if (sr) sr.textContent = "";
  }
}

function applyDocChanged(payload) {
  if (!payload || typeof payload !== "object") return;
  const docId = typeof payload.docId === "string" ? payload.docId : "";
  if (docId) refreshThumbCard(docId);
}

// The SSE writer emits only `id:`/`data:` — every frame lands as `message` with
// `type` inside the JSON. doc.changed carries `docId` for the active document;
// edits to any other file arrive as library.changed with `path` (same
// workspace-relative, "/" separator convention). Unknown types and malformed
// frames never touch the cards.
// A Map — not a plain object — so a `type` of "__proto__"/"constructor"/
// "toString" can never read an inherited member (G52).
const THUMB_EVENT_KEYS = new Map([
  ["doc.changed", "docId"],
  ["library.changed", "path"],
]);

function handleThumbFrame(event) {
  let payload = null;
  try {
    payload = JSON.parse(typeof event.data === "string" ? event.data : "");
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object") return;
  const key = THUMB_EVENT_KEYS.get(String(payload.type));
  if (key !== undefined) {
    const docId = payload[key];
    if (typeof docId === "string" && docId) refreshThumbCard(docId);
    return;
  }
  if (payload.type === "doc.meta") {
    const docId = payload.docId;
    if (typeof docId === "string" && docId) refreshThumbCardTags(docId);
  }
}

// The channel only lives while the grid is on screen — the list view has no
// thumbnails to refresh, so opening it early would waste a per-page socket.
function connectThumbEvents() {
  if (hrd.state.thumbSse) return;
  if (typeof window.EventSource !== "function") return;
  const es = new window.EventSource("/api/events", { withCredentials: true });
  es.addEventListener("message", handleThumbFrame);
  hrd.state.thumbSse = es;
}

function disconnectThumbEvents() {
  const es = hrd.state.thumbSse;
  if (es) {
    es.removeEventListener("message", handleThumbFrame);
    es.close();
    hrd.state.thumbSse = null;
  }
  if (hrd.state.thumbTagObs && typeof hrd.state.thumbTagObs.disconnect === "function") {
    hrd.state.thumbTagObs.disconnect();
    hrd.state.thumbTagObs = null;
  }
}

function renderFilesPanel(filterText) {
  const panel = document.getElementById("hr-files-panel");
  if (!panel) {
    disconnectThumbEvents();
    return;
  }
  syncExpandedForActiveDoc();
  const active = hrd.currentDocId();
  const q = (filterText || "").trim().toLowerCase();
  const showAll = Boolean(hrd.state.prefs.showAllFiles);
  const rawTree = workspaceTreeNodes();
  const tree = showAll ? unfoldNodes(rawTree) : rawTree;
  const stats = countTreeStats(tree);
  const filtered = filterTreeNodes(tree, q, showAll);
  const filesPart = showAll ? ` · ${stats.files} 个其他文件` : "";
  const footHtml = `
    <div class="hrd-vault-foot">
      <span>${stats.docs} 篇笔记 · ${stats.dirs} 个文件夹${filesPart}</span>
      <button type="button" class="hrd-vault-new" id="hrd-vault-new-btn" title="新建笔记 (⌘N)">+ 新建笔记</button>
    </div>
  `;
  const view = loadTreeView();
  if (view === "grid") {
    connectThumbEvents();
    panel.innerHTML = `<div class="hrd-tree-scroll hrd-thumb-scroll"></div>${footHtml}`;
    renderThumbGrid(panel.querySelector(".hrd-thumb-scroll"), flattenDocGroups(filtered), active);
  } else {
    disconnectThumbEvents();
    const bodyHtml = renderTreeRowsHtml(filtered, active, Boolean(q), showAll);
    const emptyMsg =
      '<div style="font-size:12px;color:var(--hr-muted);padding:10px 8px;">当前目录无匹配的 .html 笔记</div>';
    panel.innerHTML = `
      <div class="hrd-tree-scroll">${bodyHtml || emptyMsg}</div>
      ${footHtml}
    `;
  }
  panel.prepend(buildViewBar(view));
}

function filterToc(filterText) {
  const toc = document.getElementById("hr-toc");
  if (!toc) return;
  const q = (filterText || "").trim().toLowerCase();
  for (const item of toc.children) {
    const txt = (item.textContent || "").toLowerCase();
    item.style.display = !q || txt.includes(q) ? "" : "none";
  }
}

hrd.state.expandedDirs = loadExpandedDirs();
hrd.state.thumbLimit = THUMB_PAGE_SIZE;
hrd.state.thumbSeq = 0;
hrd.state.thumbSse = null;
hrd.state.thumbTagObs = null;

Object.assign(hrd, {
  assetToggleKey,
  saveExpandedDirs,
  renderFilesPanel,
  filterToc,
  loadTreeView,
  setTreeView,
  loadMoreThumbs,
  applyDocChanged,
  connectThumbEvents,
  disconnectThumbEvents,
  refreshThumbCardTags,
});
