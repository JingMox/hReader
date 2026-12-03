// The annotator engine: selection → anchor message, highlight painting via the CSS
// Custom Highlight API, click → open. Everything flows through the captured env;
// every handler is wrapped so a poisoned capture degrades silently instead of
// throwing through a hostile page's call stack.

import type { AnnotatorEnv } from "./caps.ts";
import { parseAnnotatorCommand, type HighlightItem } from "./proto.ts";
import type { DomElementLike, DomRangeLike, DomSelectionLike } from "./shapes.ts";
import {
  domBodyMapOf,
  elementOfPoint,
  insideBody,
  type DomPoint,
  type DomTextMap,
} from "./text-model.ts";

const EXACT_LIMIT = 500;
const CONTEXT_LIMIT = 64;

const HIGHLIGHT_CSS =
  "::highlight(hr-pending){background-color:rgba(255,205,80,.45);color:inherit}" +
  "::highlight(hr-resolved){background-color:rgba(140,190,150,.35);color:inherit}";

const PENDING_NAME = "hr-pending";
const RESOLVED_NAME = "hr-resolved";

interface AppliedItem {
  readonly id: string;
  readonly start: number;
  readonly end: number;
  readonly range: DomRangeLike;
}

interface ParsedRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const finite = (value: number): boolean => Number.isFinite(value);

const rectPayload = (
  rect: ParsedRect | undefined,
): { x: number; y: number; w: number; h: number } => {
  if (
    rect === undefined ||
    !finite(rect.x) ||
    !finite(rect.y) ||
    !finite(rect.width) ||
    !finite(rect.height)
  ) {
    return { x: 0, y: 0, w: 0, h: 0 };
  }
  return { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
};

interface SelectionSnapshot {
  readonly anchor: { exact: string; prefix: string; suffix: string; start: number };
  readonly selector: string | undefined;
  readonly rect: ParsedRect | undefined;
  readonly tooLong: boolean;
}

/** Convert the live selection into a text-domain snapshot, or undefined when outside. */
const snapshotOf = (
  env: AnnotatorEnv,
  body: DomElementLike,
  selection: DomSelectionLike,
  rangeAt: NonNullable<AnnotatorEnv["rangeAt"]>,
  map: DomTextMap,
): SelectionSnapshot | "empty" | undefined => {
  const range = rangeAt(selection, 0);
  if (range === undefined) return undefined;
  const { startContainer, startOffset, endContainer, endOffset } = range;
  if (!insideBody(body, startContainer) || !insideBody(body, endContainer)) {
    return "empty";
  }
  const start = map.offsetOfPoint(startContainer, startOffset);
  const end = map.offsetOfPoint(endContainer, endOffset);
  if (start === undefined || end === undefined || end <= start) return "empty";
  const text = map.text;
  const exact = text.slice(start, end);
  if (exact.length > EXACT_LIMIT)
    return {
      anchor: { exact: "", prefix: "", suffix: "", start },
      selector: undefined,
      rect: undefined,
      tooLong: true,
    };
  const prefix = text.slice(env.math.max(0, start - CONTEXT_LIMIT), start);
  const suffix = text.slice(end, end + CONTEXT_LIMIT);
  let selector: string | undefined;
  const element = elementOfPoint(startContainer);
  if (element !== undefined) selector = map.selectorOf(element);
  const rect = env.rangeRect === undefined ? undefined : env.rangeRect(range);
  return {
    anchor: { exact, prefix, suffix, start },
    selector,
    rect,
    tooLong: false,
  };
};

const clearedMessage = (): Record<string, unknown> => ({
  type: "hr-annotator/selection-cleared",
});

const selectionMessageOf = (env: AnnotatorEnv): Record<string, unknown> | null => {
  try {
    // Cheap guards first: gesture presses and collapse emits flow through here
    // constantly, so the whole-body text map only builds for a live selection.
    const { body, getSelection, rangeAt } = env;
    if (body === null || getSelection === undefined || rangeAt === undefined) return null;
    const selection = getSelection();
    if (selection === null) return clearedMessage();
    const count = selection.rangeCount;
    const collapsed = selection.isCollapsed;
    if (typeof count !== "number" || typeof collapsed !== "boolean") return null;
    if (collapsed || count < 1) return clearedMessage();
    const snapshot = snapshotOf(env, body, selection, rangeAt, domBodyMapOf(body));
    if (snapshot === "empty") return clearedMessage();
    if (snapshot === undefined) return null;
    if (snapshot.tooLong) return { type: "hr-annotator/selection-too-long" };
    const message: Record<string, unknown> = {
      type: "hr-annotator/selection",
      version: 1,
      anchor: snapshot.anchor,
      rect: rectPayload(snapshot.rect),
    };
    if (snapshot.selector !== undefined) message["selector"] = snapshot.selector;
    return message;
  } catch {
    // A poisoned capture must degrade silently — never throw through the page's stack.
    return null;
  }
};

const installStyles = (env: AnnotatorEnv): void => {
  try {
    if (env.adoptSheet?.(HIGHLIGHT_CSS)) return;
    if (env.head === null) return;
    const style = env.createElement("style");
    style.textContent = HIGHLIGHT_CSS;
    env.appendChild(env.head, style);
  } catch {
    // Stylesheet install is best-effort; highlights still register without it.
  }
};

interface AppliedTable {
  readonly byId: Map<string, AppliedItem>;
  /** Iterated view for openAt: `Map.values()` is a clobberable prototype method. */
  readonly list: AppliedItem[];
}

const clearApplied = (applied: AppliedTable): void => {
  applied.byId.clear();
  applied.list.length = 0;
};

/** Rebuild the highlight registry entries and the id→range table for click/focus. */
const applyHighlights = (
  env: AnnotatorEnv,
  items: readonly HighlightItem[],
  applied: AppliedTable,
): void => {
  try {
    clearApplied(applied);
    if (
      env.body === null ||
      env.newRange === undefined ||
      env.setRange === undefined ||
      env.makeHighlight === undefined ||
      env.highlightRegistry === undefined
    ) {
      return;
    }
    const map = domBodyMapOf(env.body);
    const pending: DomRangeLike[] = [];
    const resolved: DomRangeLike[] = [];
    for (const item of items) {
      if (item.end <= item.start || item.end > map.text.length) continue;
      // In-bounds offsets always map (start < end ≤ text.length).
      const start = map.pointAt(item.start) as unknown as DomPoint;
      const end = map.pointAt(item.end) as unknown as DomPoint;
      const range = env.newRange();
      env.setRange(range, start, end);
      const entry = { id: item.id, start: item.start, end: item.end, range };
      applied.byId.set(item.id, entry);
      applied.list[applied.list.length] = entry;
      if (item.status === "pending") pending[pending.length] = range;
      else resolved[resolved.length] = range;
    }
    env.highlightRegistry.set(PENDING_NAME, env.makeHighlight(pending));
    env.highlightRegistry.set(RESOLVED_NAME, env.makeHighlight(resolved));
  } catch {
    // Painting is best-effort; selection still works without it.
  }
};

const focusItem = (env: AnnotatorEnv, applied: AppliedTable, id: string): void => {
  try {
    const item = applied.byId.get(id);
    if (item === undefined) return;
    // The end point always lands inside the anchor's own text: a boundary START
    // resolves to the tail of the preceding (whitespace) text — its parent can
    // be a taller wrapper, scrolling the anchor out of view instead of into it.
    const element = elementOfPoint(item.range.endContainer);
    if (element === undefined) return;
    env.scrollIntoView(element);
  } catch {
    // Focus is best-effort.
  }
};

/** Hit-test a caret position against the applied highlight spans (offsets, not ranges). */
const openAt = (env: AnnotatorEnv, applied: AppliedTable, x: number, y: number): void => {
  try {
    if (env.caretFromPoint === undefined || env.body === null) return;
    const hit = env.caretFromPoint(x, y);
    if (hit === null || !insideBody(env.body, hit.node)) return;
    const map = domBodyMapOf(env.body);
    const offset = map.offsetOfPoint(hit.node, hit.offset);
    if (offset === undefined) return;
    for (const item of applied.list) {
      if (offset >= item.start && offset < item.end) {
        env.post({ type: "hr-annotator/open", id: item.id });
        return;
      }
    }
  } catch {
    // Clicks are best-effort.
  }
};

export const runAnnotator = (env: AnnotatorEnv): void => {
  const applied: AppliedTable = { byId: new Map(), list: [] };
  installStyles(env);

  // Identical consecutive emits post once: the host treats every selection
  // message as a fresh intent (it resets the draft), so a duplicate would only
  // re-show a cancelled popover or wipe a note mid-typing. Any different
  // message in between — cleared, too-long, another anchor — re-arms it.
  let lastEmit = "";
  // `g` stamps each post with the current gesture: postMessage delivery is
  // asynchronous, so the reader tells a straggler from the dismissed gesture
  // from a genuinely new selection by the stamp — it never joins the dedupe key.
  let gesture = 0;
  // The emit the selection would produce at the gesture's start: Chrome can keep
  // reporting the previous range until the collapse lands, so an emit identical
  // to it is a stale read, not a new intent — a click on an annotated highlight
  // must not reopen the popover the save just closed. Any different emit clears
  // the marker: the selection moved off its start, so a later identical emit is
  // a genuine re-select.
  let gestureStart = "";
  const postOnce = (message: Record<string, unknown>): void => {
    const key = JSON.stringify(message);
    if (key === lastEmit) return;
    lastEmit = key;
    message["g"] = gesture;
    env.post(message);
  };
  const emitCurrentSelection = (): void => {
    const message = selectionMessageOf(env);
    if (message === null) return;
    if (JSON.stringify(message) === gestureStart) return;
    gestureStart = "";
    postOnce(message);
  };

  let scheduled = false;
  let ticket = 0;
  const queueSelection = (): void => {
    if (scheduled) return;
    scheduled = true;
    const mine = ++ticket;
    const flush = (): void => {
      scheduled = false;
      if (mine === ticket) emitCurrentSelection();
    };
    if (env.raf === undefined) flush();
    else env.raf(flush);
  };

  env.onDocument("selectionchange", () => {
    queueSelection();
  });
  // The selection is complete at mouseup, so the emit posts in the event's own
  // task: a throttled or non-intersecting frame can starve rAF for seconds and
  // the popover would never open. Bumping the ticket supersedes a still-queued
  // coalesced flush — its late emit would post a stale selection that resets
  // the widget's draft mid-typing.
  env.onDocument("mouseup", () => {
    ticket += 1;
    scheduled = false;
    emitCurrentSelection();
  });
  // A press starts a new gesture: bump the stamp and supersede a flush still
  // queued by the previous gesture's tail, and remember the emit the selection
  // would produce right now — the collapse Chrome is about to apply means the
  // first emit of the gesture must come from a selection made inside it. A
  // keydown does the same so a keyboard-made selection in an already-focused
  // frame also opens the popover.
  const newGesture = (): void => {
    gesture += 1;
    ticket += 1;
    scheduled = false;
    const start = selectionMessageOf(env);
    gestureStart = start === null ? "" : JSON.stringify(start);
  };
  env.onDocument("mousedown", newGesture);
  env.onDocument("keydown", newGesture);
  env.onDocument("click", (event) => {
    if (typeof event.clientX !== "number" || typeof event.clientY !== "number") return;
    openAt(env, applied, event.clientX, event.clientY);
  });
  env.onWindow("message", (event) => {
    if (event.source !== env.parentWindow) return;
    const command = parseAnnotatorCommand(event.data);
    if (command === undefined) return;
    if (command.kind === "highlights") applyHighlights(env, command.items, applied);
    else focusItem(env, applied, command.id);
  });

  env.post({ type: "hr-annotator/hello", version: 1 });
};
