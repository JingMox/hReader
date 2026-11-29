// The MV3 service worker: wires the real `chrome` global into ExtensionApi and
// the platform fetch/crypto into the pipeline, then answers capture requests
// from the popup. All logic lives in runtime.ts — this file is only the seam
// (and is imported under a fake chrome global in tests).

import { chromeApiOf, type ChromeLike } from "./api";
import { capturePage, isCaptureRequest, type CaptureInput, type CaptureOutcome } from "./runtime";
import type { PipelineDeps } from "./assets";

declare const chrome: ChromeLike | undefined;

type FetchInit = Parameters<PipelineDeps["fetch"]>[1];

/** The worker's real dependencies — fetch carries the extension's host permissions. */
const realDeps = (): PipelineDeps => ({
  fetch: (url: string, init: FetchInit) => fetch(url, init),
  crypto: {
    digest: (algo, bytes) => crypto.subtle.digest(algo, bytes as Uint8Array<ArrayBuffer>),
  },
});

export const wireBackground = (
  chrome: ChromeLike,
): ((input: CaptureInput) => Promise<CaptureOutcome>) => {
  const api = chromeApiOf(chrome);
  const deps = realDeps();
  const capture = (input: CaptureInput): Promise<CaptureOutcome> => capturePage(api, deps, input);
  api.onRuntimeMessage((message) => {
    if (isCaptureRequest(message)) {
      const request: CaptureInput = {
        tabId: message.tabId,
        ...(message.workspace === undefined ? {} : { workspace: message.workspace }),
        dir: message.dir,
        title: message.title,
      };
      return capture(request);
    }
    return Promise.resolve({ ok: false, code: "unknown_type", message: "unknown runtime message" });
  });
  return capture;
};

if (typeof chrome !== "undefined") {
  const capture = wireBackground(chrome);
  // Test/e2e hook: the real-Chrome suite calls the capture straight on the worker target.
  (globalThis as { __hreaderCapture?: typeof capture }).__hreaderCapture = capture;
}
