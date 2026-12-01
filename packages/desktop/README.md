# @hreader/desktop

hReader's desktop workbench (Tauri v2): ships a standalone `hr` CLI daemon plus the frontend reader-app resources, and offers a Typora+Obsidian-like workspace file tree, outline view, annotation drawer, custom JSON themes, an empty-workspace onboarding flow, and native export.

## Startup chain

1. Parse arguments (`--home` / `--workspace` / `--cli-path` / `--port` / `--open` / `--smoke`).
2. On a GUI double-click launch with no arguments, ignore the filesystem root `/` (Finder's default cwd): prefer restoring the last workspace, then fall back to `~/Documents/hReader`.
3. Locate `hr`: `--cli-path` > `HREADER_CLI` > `PATH` > the app bundle's built-in `resources/cli/cli.mjs` (`src/cli_locate.rs`).
4. If the workspace already has `.html` documents: read `<home>/.hreader/daemon.json` and use the three-state decision to reuse or spawn `hr serve` (`src/spawn_decision.rs` / `src/supervisor.rs`), open the local service page and inject the workbench layer (`src/workbench/` + `webview/`); when WKWebView's cross-origin first navigation is denied a cookie, `/reauth` fires automatically to complete same-origin authentication.
5. If the workspace has no `.html` documents yet (or the folder is empty): load the built-in empty-workspace page directly (`LaunchTarget::Empty` -> `ui/index.html`) and wait for the user to create a document, open an HTML file, or switch workspace directories before spawning the daemon on demand — no unrequested temp files are written to disk.

## Module responsibilities

| File                         | Responsibility                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `src/options.rs`             | Argument parsing (pure logic)                                                                                                             |
| `src/open_arg.rs`            | `--open <file>` / file-association path -> workspace-relative docId (pure logic)                                                          |
| `src/cli_locate.rs`          | Multi-level locating of the `hr` CLI and bundled resources (pure logic)                                                                   |
| `src/daemon_file.rs`         | Three-state reading of `daemon.json` (pure logic)                                                                                         |
| `src/spawn_decision.rs`      | Reuse / spawn / port-conflict decision (pure logic)                                                                                       |
| `src/child_registry.rs`      | Child-process registry and graceful-exit cleanup (pure logic)                                                                             |
| `src/shortcut.rs`            | `accels.json` global-shortcut validation and parsing (pure logic)                                                                         |
| `src/url_build.rs`           | bootstrap / reader URL escaping and assembly (pure logic)                                                                                 |
| `src/redact.rs`              | Token redaction for logs and diagnostic output (pure logic)                                                                               |
| `src/workbench/`             | Recursive file tree (`tree.rs`), custom JSON themes (`themes.rs`), HTML templates (`templates.rs`), Webview script assembly (`script.rs`) |
| `webview/` + `templates/`    | Webview interaction scripts/styles and HTML/theme template files managed by ESLint and Prettier                                           |
| `src/supervisor.rs`          | Platform side effects: liveness probing, `hr serve` child management and reaping                                                          |
| `src/smoke.rs`               | `--smoke`: windowless three-stage link self-check                                                                                         |
| `src/window.rs`              | Platform side effects: Tauri window, native menus, file picking, global shortcuts, `/reauth`                                              |
| `src/lib.rs` / `src/main.rs` | Assembly and process entry                                                                                                                |

The `packages/desktop/scripts/check.sh` static gate enforces: `tauri::` / `use tauri` may only appear in `src/{lib,main,window}.rs`; pure-logic modules run their full unit-test suite with no window or network.

## Common commands

```bash
pnpm desktop:check   # tauri boundary check + cargo fmt --check + cargo clippy --all-targets -- -D warnings + cargo test
pnpm desktop:build   # syncs bundled app/cli/styles resources and runs tauri build
```

Headless `--smoke` check (stdout emits a single line of redacted JSON):

```bash
cd packages/desktop/src-tauri
cargo run -- --smoke --home /tmp/hr-home --workspace /tmp/hr-ws --cli-path /path/to/hr
```

## Daemon home isolation

By default the desktop app keeps its own state in the app-private data directory rather than `$HOME` (macOS `~/Library/Application Support/com.hreader.desktop`, Windows `%APPDATA%/com.hreader.desktop`, Linux `~/.local/share/com.hreader.desktop`), so it never misreads or overwrites a `~/.hreader/daemon.json` the user started manually in a terminal.
