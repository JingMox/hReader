// Kill-test subject as a real subprocess — does a real wx tmp write, parks at
// an IPC barrier, and only renames once the parent says go. Getting SIGKILLed
// at that point reproduces the real crash scene — "tmp residue, original file
// untouched"; no mocks allowed.

import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";

import { nodePatchDeps } from "../src/io/node-fs.ts";

const [target] = process.argv.slice(2);
if (target === undefined) throw new Error("kill-writer needs a target file path");

const tmp = join(
  dirname(target),
  `.hr-tmp.${String(process.pid)}.${randomBytes(6).toString("hex")}.${basename(target)}`,
);
const handle = await nodePatchDeps.fs.open(tmp);
await handle.write(new TextEncoder().encode("half-written payload"));
await handle.sync();
await nodePatchDeps.fs.close(handle);

process.send?.({ ready: true, tmp });

process.once("message", async () => {
  await nodePatchDeps.fs.rename(tmp, target);
  process.send?.({ renamed: true });
  process.exit(0);
});

setInterval(() => undefined, 1_000);
