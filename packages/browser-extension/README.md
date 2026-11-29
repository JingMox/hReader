# @hreader/browser-extension

Manifest V3 extension for Chrome and Edge that saves the current page into hReader through the `hr native-host` native-messaging host. Serialized page HTML plus deduplicated assets land as a normal workspace document (`<dir>/<slug>/index.html` + `assets/`), exactly like a CLI capture.

## Install the browser extension

1. Build the bundle:

   ```bash
   pnpm -F @hreader/browser-extension build
   # Output: packages/browser-extension/dist/ (manifest.json, background.js,
   # serialize.js, popup.html/js/css, icons)
   ```

2. Install the native-messaging host and register at least one workspace:

   ```bash
   hr install-browser-host --workspace <dir>
   # writes the host manifest + launcher into the browser's NativeMessagingHosts
   # location and records <dir> in ~/.hreader/browser-host.json
   ```

3. Load the unpacked extension:

   - **Chrome**: `chrome://extensions` → enable _Developer mode_ → _Load unpacked_ → pick `packages/browser-extension/dist`.
   - **Edge**: `edge://extensions` → same flow. The manifest's `allowed_origins` already covers the shared extension id, so both browsers talk to the same host.

4. Reload the extension once after installing or updating the host, then use the toolbar action on any normal page. `chrome://`, Web Store, and `file://` pages (without file access) cannot be captured.

Notes:

- The popup asks for `<all_urls>` host access the first time you save. Granting it lets the service worker fetch cross-origin images, fonts and stylesheets; declining still captures same-origin assets.
- The extension id is pinned by the public `key` in `manifest.json`, so developer-mode reloads keep the host allowlist entry.
- No content scripts, no remote code, no network beyond the assets referenced by the saved page and the local native host.

## Layout

| Path                                      | Role                                                   |
| ----------------------------------------- | ------------------------------------------------------ |
| `src/serialize.ts`                        | In-page serializer (runs inside `serialize.js`)        |
| `src/css.ts`                              | CSS `url()`/`@import` tokenizer and rewriter           |
| `src/assets.ts`                           | Fetch/dedup/sniff/rewrite pipeline with injected fetch |
| `src/gate.ts`, `src/limits.ts`            | Exact wire-size gate before `sendNativeMessage`        |
| `src/runtime.ts`                          | Host handshake, capture pipeline, popup state machine  |
| `src/api.ts`                              | `ExtensionApi` seam over `chrome.*`                    |
| `src/background.ts`                       | MV3 service worker entry                               |
| `src/popup.ts`, `popup.html`, `popup.css` | Toolbar popup (Chinese UI copy)                        |
| `scripts/build.mjs`                       | esbuild bundle + static files + icon PNGs into `dist/` |
