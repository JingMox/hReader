// The popup entry: wires the real `chrome` global + this page's document into
// popupMain. All state and copy live in runtime.ts — under tests this module is
// imported with fake globals in place.

import { chromeApiOf, type ChromeLike } from "./api";
import { popupMain, type PopupDocument, type PopupHandle } from "./runtime";

declare const chrome: ChromeLike | undefined;
declare const document: unknown;

export const wirePopup = (chrome: ChromeLike, doc: unknown): PopupHandle =>
  popupMain(chromeApiOf(chrome), doc as PopupDocument);

let handle: PopupHandle | undefined;
if (typeof chrome !== "undefined" && typeof document !== "undefined") {
  handle = wirePopup(chrome, document);
}

/** Exposed so a test importing this entry can await the boot pass. */
export const popupHandle = handle;
