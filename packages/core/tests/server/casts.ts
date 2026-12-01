// This layer is the type exit for test doubles: "real class + Object.assign"
// constructs genuine `ServerResponse`/`IncomingMessage` instances, no `as`
// anywhere (the repo bans both assertions and disables), and the double's
// methods come from the structured object passed in.

import { mkdtempSync, watch, type FSWatcher } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";

const watched: { readonly dir: string; readonly watcher: FSWatcher }[] = [];

/** A real `ServerResponse` shell (`instanceof` holds); `write`/`writeHead`/`end` are overridden by `stub`. */
export const responseLike = (stub: object): ServerResponse =>
  Object.assign(new ServerResponse(new IncomingMessage(new Socket())), stub);

/** A real `IncomingMessage` shell; events/data come from `stub` (or are pushed by the caller). */
export const requestLike = (stub: object): IncomingMessage =>
  Object.assign(new IncomingMessage(new Socket()), stub);

/** `WatchFn`'s return type is `FSWatcher` and cannot be newed: really watch an empty temp dir, closed centrally when done. */
export const watcherLike = (): FSWatcher => {
  const dir = mkdtempSync(join(tmpdir(), "hr-watch-"));
  const watcher = watch(dir, { persistent: false });
  watched.push({ dir, watcher });
  return watcher;
};

export const disposeWatchers = (): void => {
  for (const entry of watched.splice(0)) {
    entry.watcher.close();
    rmSync(entry.dir, { recursive: true, force: true });
  }
};
