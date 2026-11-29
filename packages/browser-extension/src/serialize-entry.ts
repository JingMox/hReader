// The page-side bundle entry: injected by chrome.scripting.executeScript into
// the active tab. The result travels two ways — as the statement's completion
// value (what executeScript reports) and as a global for test harnesses.

import type { DomDocument } from "./dom";
import { serializePage } from "./serialize";

declare const document: DomDocument;

const result = serializePage(document);

// The completion value must stay JSON-shaped: the canvases Map crosses the
// boundary as [id, dataUrl] pairs, and the worker rebuilds the Map from them.
(globalThis as { __hreaderSerializeResult?: unknown }).__hreaderSerializeResult = {
  ...result,
  canvases: [...result.canvases],
};
