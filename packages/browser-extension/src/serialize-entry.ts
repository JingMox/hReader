// The page-side bundle entry: injected by chrome.scripting.executeScript into
// the active tab. The result travels two ways — as the statement's completion
// value (what executeScript reports) and as a global for test harnesses.

import type { DomDocument } from "./dom";
import { serializePage } from "./serialize";

declare const document: DomDocument;

const result = serializePage(document);

(globalThis as { __hreaderSerializeResult?: unknown }).__hreaderSerializeResult = result;
