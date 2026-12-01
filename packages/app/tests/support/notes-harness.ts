// Shared fixture for annotation-UI wiring: real `boot()` + fake Host + recording IO.
// Assertions only read `fake.calls` / `store.get()` / `posted`; no private functions called at middle layers.

import { vi } from "vitest";

import { boot } from "../../src/boot.ts";
import type { AppIo } from "../../src/io.ts";
import type { AnnotationCard } from "../../src/notes.ts";
import type { RawSelection } from "../../src/widgets/selection.ts";
import { harnessOf } from "./boot-harness.ts";
import { guardedOf } from "./guarded.ts";

export const ROOT = "#hr-root";
export const TEXT = "第一段正文，供 c 键与划词使用。";

export interface Posted {
  readonly body: Readonly<Record<string, unknown>>;
  readonly path: string;
}

/** A hanging POST: the test decides when it succeeds/fails, used to assert behavior "while unresolved". */
export interface PendingPost {
  readonly settle: () => void;
  readonly fail: () => void;
}

const ioOf = (
  posted: Posted[],
  mode: "ok" | "fail" | "pending",
  pending: PendingPost[],
): AppIo => ({
  text: () => Promise.resolve("<p>一</p>"),
  json: (path) => Promise.reject(new Error(`${path} must not be read`)),
  post: (path: string, body: Readonly<Record<string, unknown>>, guard) => {
    posted.push({ path, body });
    const settled = () => guardedOf({ revision: path.endsWith("/undo") ? "r9" : "r2" }, guard);
    if (mode === "fail") return Promise.reject(new Error("boom"));
    if (mode === "ok") return Promise.resolve(settled());
    return new Promise((resolve, reject) => {
      pending.push({
        settle: () => {
          resolve(settled());
        },
        fail: () => {
          reject(new Error("boom"));
        },
      });
    });
  },
});

/** Same shape as the server contract (`guard.isDiffResponse`): the fake must not be laxer than the real reply. */
const DIFF_WIRE = {
  nodeId: "hr-a",
  before: "服务端已有",
  after: "服务端已有新段落",
  chunks: [{ kind: "ins" as const, text: "新段落" }],
  degraded: false,
};

const loadedCards = (): readonly AnnotationCard[] => [
  { id: "an-1111aaaa", nodeId: "hr-a", note: "服务端已有", status: "pending" },
];

export const notesOf = (
  overrides: {
    readonly failPost?: boolean;
    readonly lost?: readonly string[];
    readonly diagnostics?: readonly string[];
    readonly pendingPost?: boolean;
    /** The diff reply carries a degradation declaration (of the three levels: "re-identified by position"): the panel must show it to the user verbatim. */
    readonly diffReason?: string;
  } = {},
) => {
  const posted: Posted[] = [];
  const pending: PendingPost[] = [];
  const lost = overrides.lost ?? [];
  const diagnostics = overrides.diagnostics ?? [];
  const mode =
    overrides.pendingPost === true ? "pending" : overrides.failPost === true ? "fail" : "ok";
  const io = ioOf(posted, mode, pending);
  const fetchAnnotations = vi.fn(() =>
    Promise.resolve({ annotations: loadedCards(), lost, diagnostics }),
  );
  const diffWire =
    overrides.diffReason === undefined
      ? DIFF_WIRE
      : { ...DIFF_WIRE, degraded: true, degradedReason: overrides.diffReason };
  const fetchDiff = vi.fn(() => Promise.resolve(diffWire));
  return {
    posted,
    pending,
    fetchAnnotations,
    fetchDiff,
    notes: {
      io,
      fetchAnnotations,
      fetchDiff,
      textOf: (id: string) => (id === "hr-a" ? TEXT : undefined),
    },
  };
};

export const bootedWith = (overrides: Parameters<typeof notesOf>[0] = {}) => {
  const h = harnessOf(true);
  const spy = notesOf(overrides);
  const booted = boot({ ...h.deps, notes: spy.notes });
  return { ...h, ...spy, booted };
};

export type Booted = ReturnType<typeof bootedWith>;

export const draftOf = (h: Booted, text: string): void => {
  h.store.dispatch({ kind: "noteChanged", text });
};

export const shiftD = { key: "D", shiftKey: true };

export const selectOf = (h: Booted, raw: RawSelection): void => {
  const select = h.booted.selection;
  if (select === undefined) throw new Error("boot().selection is not wired");
  select(raw);
};

export const pendingWrites = (h: Booted): readonly string[] =>
  h.fake.calls
    .filter((call) => call.op === "children" && call.args[0] === `${ROOT} #hr-notes-pending`)
    .map((call) => call.args[1] ?? "");

/** A real selection (the input shape of `boot().selection`). */
export const SELECTION = {
  nodeId: "hr-a",
  blockText: TEXT,
  start: 2,
  end: 6,
  crossBlock: false,
} as const;

/** The DOM subset of a side-rail card click event (the `event.target.closest` chain). */
export const CARD_EVENT = {
  closest: () => ({ getAttribute: () => "an-1111aaaa" }),
};

export const flashCalls = (h: Booted): readonly (readonly string[])[] =>
  h.fake.calls
    .filter((call) => call.op === "cls" && call.args[1] === "hr-flash")
    .map((call) => call.args);

/** Click submit/cancel: the entry is the real button selectors in the template (no private `wireSubmit` calls). */
export const submitOf = (h: Booted): void => {
  h.fake.fire(`${ROOT} #hr-note-submit`, "click", {});
};

export const cancelOf = (h: Booted): void => {
  h.fake.fire(`${ROOT} #hr-note-cancel`, "click", {});
};

/** The last text value written to a class of elements (`undefined` when there is no write point). */
export const lastTextOf = (h: Booted, selectorPart: string): string | undefined =>
  h.fake.calls
    .filter((call) => call.op === "text" && call.args[0]?.includes(selectorPart) === true)
    .at(-1)?.args[1];

/** User-visible notices: error element / notice element / statusbar — any non-empty counts as "the notice reached". */
export const hintsOf = (h: Booted): readonly string[] =>
  h.fake.calls
    .filter(
      (call) =>
        call.op === "text" &&
        ["#hr-note-error", "#hr-note-hint", "#hr-statusbar"].some(
          (part) => call.args[0]?.includes(part) === true,
        ) &&
        (call.args[1] ?? "") !== "",
    )
    .map((call) => call.args[1] ?? "");

/** Number of times this copy appears in any write point (text/children): diagnostics landing in the side rail or the statusbar both count as "told the user". */
export const writesContaining = (h: Booted, needle: string): number =>
  h.fake.calls.filter(
    (call) =>
      (call.op === "text" || call.op === "children") &&
      call.args.some((arg) => arg.includes(needle)),
  ).length;
