#!/usr/bin/env bash
# The desktop shell's static gate: layer boundary + formatting + lint (including the tests/ targets) + unit tests. Zero exemptions: clippy runs with -D warnings.
set -euo pipefail
cd "$(dirname "$0")/.."

# Layer boundary: `use tauri` may only appear in the whitelisted window-building files —
# once a pure-logic module touches tauri, it can only be tested inside the GUI process, and `cargo test` degrades to "compiles = passes".
allowed="src-tauri/src/lib.rs src-tauri/src/main.rs src-tauri/src/window.rs"
leaked=$(grep -rl -E 'use tauri|tauri::|#\[tauri::command\]' src-tauri/src --include='*.rs' | grep -v -x -E "$(echo "$allowed" | tr ' ' '|')" || true)
if [ -n "$leaked" ]; then
  echo "Layer boundary violated: these files must not touch tauri — $leaked" >&2
  exit 1
fi

cd src-tauri
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
