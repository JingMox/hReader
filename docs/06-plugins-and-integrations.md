# Plugin & Agent Integration Guide

hReader is a local-first library for your HTML: keep, view, and annotate any HTML safely, and let AI write in your own templates. It is built so human readers and AI coding agents work on the exact same `.html` files — inside one sandboxed workspace — without copying files around or regenerating thousands of lines on every edit.

---

## 1. MCP Server (`@hreader/mcp-server`)

### Installation

Download `hreader-mcp-server.tar.gz` from [GitHub Releases](https://github.com/JingMox/hReader/releases) and extract it anywhere (only **Node.js `>= 22`** is required — all JS dependencies and built-in `styles/` are bundled):

```bash
tar -xzf hreader-mcp-server.tar.gz -C ~/.local/share/
```

Or build directly from this monorepo:

```bash
pnpm install --frozen-lockfile
pnpm -C packages/mcp-server build
# Entry: packages/mcp-server/dist/main.js
```

### Exposed MCP Capabilities

| Tool                    | Purpose                                                     |
| ----------------------- | ----------------------------------------------------------- |
| `hr_outline`            | Inspect compact heading/node IDs, word counts & annotations (`pendingAnnotations` for hr-meta, `sidecarAnnotations` for the `.hreader/annotations/` store — absent when the doc has none); on non-managed documents it also returns `blocks` (block addresses, see below) or `blocksHint` |
| `hr_read_node`          | Read a single subtree by CSS selector, `data-hr-id`, or a block `address` (exactly one of `nodeId` / `address`) |
| `hr_create_doc`         | Create a new semantic HTML document inside `--workspace`; optional `kind` (`note` / `report` / `minutes` / `brief` / `slides`) starts from that kind's skeleton |
| `hr_import_doc`         | Convert foreign HTML (saved pages, scripted decks) into a managed `*.hr.html` document; the report lists what was stripped |
| `hr_patch_node`         | Atomic `replace`, `insert_before`, `insert_after`, `append`, or `delete`; layout problems in the fragment come back as `warnings`; `address` targets a block on any HTML (`append` is not allowed there) |
| `hr_apply_style`        | Apply visual theme CSS or check tone / forbidden words      |
| `hr_resolve_annotation` | Mark reader annotations resolved / replied (hr-meta first, sidecar fallback; the reply carries `source`) |
| `hr_list_annotations`   | List merged hr-meta + sidecar annotations: `filePath` for one doc, omitted for a bounded workspace scan (≤500 docs / ≤1000 entries, `truncated` flag); `status` filters `pending` / `resolved` / `all` |
| `hr_get_meta`           | Read one doc's metadata row (`tags`, `sourceUrl`, `createdBy`, `savedAt`) from `.hreader/meta.json` — path-keyed, so a rename loses it |
| `hr_set_meta`           | Merge-write a doc's metadata: `tags` replaces, `addTags`/`removeTags` edit the list (case-insensitive), `sourceUrl` sets or `null` clears; recorded `by: "agent"` |
| `hr_search`             | Full-text search over the whole workspace (doc title/headings/body/tags + annotations): `{ query, limit? }` → `{ results: [{path, title, kind, annotationId?, tags, score, snippet, highlights}], total, combine, truncated, diagnostics }` |
| `hr_list_templates`     | List templates merged across the three tiers (builtin < `~/.hreader/templates` < `<workspace>/.hreader/templates`); broken entries land in `diagnostics` |
| `hr_get_template`       | Read one template's manifest plus bounded `entry` / `style` / `guide` texts and the asset list |
| `hr_create_from_template` | Draft a document from a template id (default `blank-html`); assets land under `<stem>_files/` |
| `hr_save_template`      | Save a workspace page plus its `<stem>_files/` as a template (user tier with `global: true`); `style` / `guide` args override the auto-extracted values |
| `hr_undo`               | Roll back the previous write snapshot                       |

Prompts exported: `use-hreader-style`, `extract-template` (reads 1–5 sample pages, derives shared `style.css`/`guide.md` rules, then calls `hr_save_template`).

### Editing Any HTML by Block Address

Managed documents are not the only editable kind: any HTML page — including a foreign document without a single `data-hr-id` — exposes leaf blocks (paragraphs, headings, list items, tables, figures, …) under stable addresses of the form `css:<selector-path>@<fingerprint>`. Table cells are not addressable on their own — the whole `table` is the block. The flow is the same outline → read → patch loop, with `address` replacing `nodeId`:

1. `hr_outline` on a non-managed document adds `blocks: [{ address, tag, textPreview }]` in document order (capped at 2000 entries, then `blocksTruncated: true`). Managed documents keep their original payload; script-rendered pages return `blocksHint` instead — their real source is the script that generates the body, which is what you should edit.
2. `hr_read_node { filePath, address }` returns the block's `outerHTML` (the `nodeId`/`address` pair is exactly-one; both or neither is `invalid_input`).
3. `hr_patch_node { filePath, address, action }` writes through the usual pipeline (lock, snapshot, `hr_undo`): `replace` / `delete` / `insert_before` / `insert_after` — `append` is `invalid_input` since a leaf block has no children. The result carries the new block's `address` (`null` after `delete`); a write can invalidate the old address, so use the returned one or re-outline for follow-up edits. A document that changed under the address fails with `target_moved`.

The CLI mirrors the same surface: `hr outline <file>` prints the block list after the outline (`--json` adds the same keys), and `hr read`/`hr patch` take `--address <addr>` in place of the `<nodeId|selector>` positional.

### Document Permissions (read-only for agents)

Foreign HTML is served under two independent permission dimensions — **scripts** and **network** — granted by the user in the reader UI: per-document toggles in the bottom bar, plus global `allow`/`deny`/`per-doc` modes. Per-document grants live in `<workspace>/.hreader/trust.json` (keyed by document path); global modes in `<home>/.hreader/permissions.json`. Agents cannot change either: no MCP tool or `hr` command writes permission state — the effective values reported by `GET /api/doc/:id/info` (`permissions`) are read-only.

### Client Configurations (`stdio`)

Always pass `--workspace <your-docs-dir>` so host apps that launch servers from `/` or `$HOME` enforce the right sandbox root.

#### Claude Desktop / Cursor / Antigravity (`mcpServers`)

```json
{
  "mcpServers": {
    "hreader": {
      "command": "node",
      "args": [
        "/ABSOLUTE/PATH/TO/hreader-mcp-server/dist/main.js",
        "--workspace",
        "/ABSOLUTE/PATH/TO/YOUR/DOCUMENTS"
      ]
    }
  }
}
```

#### Streamable HTTP Transport

```bash
node /path/to/hreader-mcp-server/dist/main.js --http 3000 --workspace /path/to/docs
```

---

## 2. Standalone Agent Skill (`skills/hreader/`)

Download `hreader-skill.tar.gz` or `hreader-skill.zip` from Releases (or run `pnpm skill:pack` from source to build `release-artifacts/hreader-skill/`).

It contains:
- `SKILL.md` — Agent operating instructions and the 5-primitive workflow (`outline` -> `read` -> temp fragment -> `patch` -> verify)
- `references/components-spec.md` — Copy-ready HTML patterns for all 8 semantic components, plus the structure rules that `hr check` / `hr patch` enforce
- `references/style-authoring.md` — Authoring custom `style.yaml` voice specs
- `scripts/hr.mjs` — Launcher wrapping bundled `scripts/cli.mjs` and `scripts/styles/`

Quick test:

```bash
node /path/to/hreader-skill/scripts/hr.mjs outline /path/to/doc.html
```

---

## 3. Pi Coding Agent Extension (`packages/pi-extension`)

Single-file extension [`packages/pi-extension/pi-hreader.ts`](../packages/pi-extension/pi-hreader.ts):

- `/hreader <doc.html>` — Start/attach to `hr serve`, show local reader link, and subscribe to live reader SSE annotations.
- `/hr-style <style-id>` — Switch or inspect active writing-style rules (`atelier-editorial` or `.hreader/style.yaml`).
- Pending annotations made in the browser or desktop app are formatted into the agent session context automatically.

Smoke test in repo:

```bash
pnpm smoke:pi
```

---

## 4. DeepSeek Harness Bundle (`packages/dsh-bundle`)

Cordis plugin package [`packages/dsh-bundle/`](../packages/dsh-bundle):

```bash
pnpm -C packages/dsh-bundle build
dsh plugin --profile <your-profile> add "$(pwd)/packages/dsh-bundle"
```

- Weaves `hreader` language & semantic component specifications directly into `systemPrompt.section` via `compileTone`.
- Accepts optional `workspace` and `styleId` plugin configuration (defaults to current working directory and `atelier-editorial`).

---

## 5. Customizing Desktop UI Themes vs. Document Visual Styles

hReader cleanly separates **Desktop Chrome Appearance** from **Document Visual Print Styles**:

1. **Desktop UI Theme (`~/.hreader/themes/*.json` or `<workspace>/.hreader/themes/*.json`)**:
   Controls sidebar, background, accent, borders, and canvas surfaces inside the Tauri workbench without altering `.html` document bytes.
2. **Document Visual Style (`styles/<id>/theme.css` or `.hreader/style.yaml`)**:
   Controls embedded typographic layout, component styling, and editorial tone prompts stored with or compiled into the `.html` document itself (`hr style --visual` / `hr style --tone`).

---

## 6. Document Thumbnails (`hr serve` + `hr thumb`)

Both surfaces render the **first screen** of a document through the same export pipeline (scripts never run, the network follows the effective permission, out-of-workspace docs get no grant): the page lays out at a 1200×800 viewport and the PNG is downscaled to 600×400. Requires Chrome/Edge/Chromium.

- **HTTP**: `GET /api/doc/<docId>/thumb` on `hr serve` (cookie auth — `Origin: null` gets 403). Replies `image/png` with `cache-control: private, max-age=0, must-revalidate` and an `etag` equal to the document's sha256; `If-None-Match` gets a 304. A render failure answers the export pipeline's JSON error shape (`chrome_missing` / `chrome_failed` / `render_timeout` / `render_empty`).
- **CLI**: `hr thumb <file> [--out <png>]` — without `--out` the PNG goes to stdout, but only when stdout is not a TTY (on a terminal, `--out` is required); `--json` reports `{png,bytes,width,height,out}`.
- **Cache**: generations are cached at `<workspace>/.hreader/thumbs/<sha256 of doc bytes>.png` (LRU-evicted at 500 MB); at most one generation runs at a time per process, queued FIFO, and concurrent requests for the same document share one generation. `.hreader/**` is never indexed, listed, or served.

---

## 7. Browser Extension (`packages/browser-extension`)

Manifest V3 extension for Chrome and Edge: the toolbar action serializes the current page, fetches its assets in the service worker, and hands the bundle to the `hr native-host` native-messaging host, which writes a normal workspace document (`<dir>/<slug>/index.html` + `assets/`).

- Build with `pnpm -F @hreader/browser-extension build`, install the host with `hr install-browser-host --workspace <dir>`, then load `packages/browser-extension/dist` unpacked.
- Install and browser notes: [`packages/browser-extension/README.md`](../packages/browser-extension/README.md).
