// Concurrent-patch test subject as a real subprocess — runs the real
// `patchFile` (real fs, real lock) and only IPCs the result back to the parent.

import { loadSrc } from "./load-src.mjs";

const { nodePatchDeps, patchFile } = await loadSrc("../src/io/index.ts");

const [workspace, file, html, timeoutMs] = process.argv.slice(2);
if (workspace === undefined || file === undefined || html === undefined) {
  throw new Error("patch-worker needs <workspace> <file> <html> [timeoutMs]");
}

process.send?.({ ready: true });

process.once("message", async () => {
  try {
    const result = await patchFile(
      { workspace, file, request: { targetId: "box", action: "append", html } },
      nodePatchDeps,
      { lockTimeoutMs: Number(timeoutMs ?? "0") },
    );
    process.send?.({ ok: true, changed: result.changed, newIds: result.newIds });
  } catch (error) {
    process.send?.({
      ok: false,
      code: String(Reflect.get(Object(error), "code") ?? "no_code"),
      message: String(Reflect.get(Object(error), "message") ?? error),
    });
  }
  process.exit(0);
});
