// Real child-process worker for sidecar annotation concurrency tests: runs the real
// `addSidecarAnnotation`/`migrateMetaAnnotations` (real fs, real lock) and only reports results to
// the parent over IPC.

import { loadSrc } from "./load-src.mjs";

const { nodePatchDeps } = await loadSrc("../src/io/index.ts");
const { addSidecarAnnotation, migrateMetaAnnotations } = await loadSrc("../src/ops/sidecar-ops.ts");

const [workspace, file, mode, notePrefix, count, timeoutMs] = process.argv.slice(2);
if (workspace === undefined || file === undefined || mode === undefined) {
  throw new Error(
    "annotate-worker needs <workspace> <file> <add|migrate> [notePrefix] [count] [timeoutMs]",
  );
}

const options = { lockTimeoutMs: Number(timeoutMs ?? "0") };
const total = Number(count ?? "1");

const report = (payload) => {
  process.send?.(payload);
};

const addLoop = async () => {
  const ids = [];
  for (let index = 0; index < total; index += 1) {
    const result = await addSidecarAnnotation(
      {
        workspace,
        file,
        selector: "body > article:nth-of-type(1) > p:nth-of-type(1)",
        anchor: { exact: "正文一", prefix: "", suffix: "", start: 0 },
        note: `${notePrefix ?? "note"}-${String(index)}`,
      },
      nodePatchDeps,
      options,
    );
    ids.push(result.annotation.id);
  }
  report({ ok: true, ids });
};

const migrateOnce = async () => {
  const result = await migrateMetaAnnotations({ workspace, file }, nodePatchDeps, options);
  report({ ok: true, migrated: result.migrated, skipped: result.skipped, changed: result.changed });
};

process.send?.({ ready: true });

process.once("message", async () => {
  try {
    if (mode === "add") await addLoop();
    else if (mode === "migrate") await migrateOnce();
    else report({ ok: false, code: "bad_mode", message: `unknown mode: ${mode}` });
  } catch (error) {
    report({
      ok: false,
      code: String(Reflect.get(Object(error), "code") ?? "no_code"),
      message: String(Reflect.get(Object(error), "message") ?? error),
    });
  }
  process.exit(0);
});
