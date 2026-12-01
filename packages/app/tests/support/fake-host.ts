// This layer owns: a fake `Host` implementation — records the **call sequence** (not the final DOM);
// "write only changes" can only be proven on the sequence: a full reload and a per-block update may look the same in the final DOM but differ in the call sequence.

import type { DocEventLike, ElementLike, Host, NodeSpec, TargetLike } from "../../src/dom.ts";
import {
  initialState,
  type OutlineNode,
  type ReaderIntent,
  type ReaderState,
} from "../../src/state.ts";
import type { Store } from "../../src/store.ts";

export interface HostCall {
  readonly op: string;
  readonly args: readonly string[];
}

export interface FakeHost {
  readonly host: Host;
  readonly calls: readonly HostCall[];
  /** `all` hits registered per selector by tests (empty by default). */
  readonly all: Map<string, readonly ElementLike[]>;
  /** Operation names only — easier to read than diffing args line by line when asserting "an op did not happen". */
  readonly ops: () => readonly string[];
  /** Fire a handler registered by `on` (simulate click/change). */
  readonly fire: (selector: string, type: string, target: TargetLike) => void;
  /** Fire a handler registered by `onDocument` (a `#document`-targeted event — e.g. `securitypolicyviolation`). */
  readonly fireDocument: (type: string, event: DocEventLike) => void;
  /** Event types registered on a selector. */
  readonly listeners: () => readonly string[];
}

const textOpsOf = (
  calls: HostCall[],
  all: Map<string, readonly ElementLike[]>,
): Pick<Host, "text" | "attr" | "html" | "cls" | "scrollTo" | "focus" | "all"> => {
  const record = (op: string, args: readonly string[]): void => {
    calls.push({ op, args });
  };
  return {
    text: (selector, value) => {
      record("text", [selector, value]);
    },
    attr: (selector, name, value) => {
      record("attr", [selector, name, value ?? "<removed>"]);
    },
    html: (selector, markup) => {
      record("html", [selector, markup]);
    },
    cls: (selector, name, on) => {
      record("cls", [selector, name, on ? "1" : "0"]);
    },
    scrollTo: (selector) => {
      record("scrollTo", [selector]);
    },
    focus: (selector) => {
      record("focus", [selector]);
    },
    all: (selector) => {
      record("all", [selector]);
      return all.get(selector) ?? [];
    },
  };
};

const treeOpsOf = (
  calls: HostCall[],
  handlers: Map<string, (target: TargetLike) => void>,
  docHandlers: Map<string, (event: DocEventLike) => void>,
  blocksOf: (markup: string) => ReadonlyMap<string, string>,
): Pick<
  Host,
  "children" | "blocks" | "blockHtml" | "removeBlock" | "on" | "onDocument" | "destroy"
> => ({
  ...shapeOpsOf(calls, blocksOf),
  ...eventsOpsOf(calls, handlers, docHandlers),
});

const shapeOpsOf = (
  calls: HostCall[],
  blocksOf: (markup: string) => ReadonlyMap<string, string>,
): Pick<Host, "children" | "blocks" | "blockHtml" | "removeBlock"> => {
  const record = (op: string, args: readonly string[]): void => {
    calls.push({ op, args });
  };
  return {
    children: (selector, specs: readonly NodeSpec[]) => {
      record("children", [selector, JSON.stringify(specs)]);
    },
    blocks: (markup) => {
      record("blocks", [markup]);
      return blocksOf(markup);
    },
    blockHtml: (id, markup) => {
      record("blockHtml", [id, markup]);
    },
    removeBlock: (id) => {
      record("removeBlock", [id]);
    },
  };
};

// Same shape as `createDomHost`'s adapter: pre-resolves `closest` into `tocId` (widgets only read tocId).
const eventsOpsOf = (
  calls: HostCall[],
  handlers: Map<string, (target: TargetLike) => void>,
  docHandlers: Map<string, (event: DocEventLike) => void>,
): Pick<Host, "on" | "onDocument" | "destroy"> => {
  const record = (op: string, args: readonly string[]): void => {
    calls.push({ op, args });
  };
  return {
    on: (selector, type, handler) => {
      record("on", [selector, type]);
      const adapted = (target: TargetLike): void => {
        handler({
          ...target,
          tocId:
            target.tocId ??
            target.closest?.("[data-toc-id]")?.getAttribute("data-toc-id") ??
            undefined,
          blockId:
            target.blockId ??
            target.closest?.("[data-hr-id]:not(article)")?.getAttribute("data-hr-id") ??
            undefined,
        });
      };
      handlers.set(`${selector}|${type}`, adapted);
      return () => {
        handlers.delete(`${selector}|${type}`);
        record("off", [selector, type]);
      };
    },
    // `document` is not an element selector: document-targeted events (e.g. `securitypolicyviolation`) get their own registry under a reserved key prefix.
    onDocument: (type, handler) => {
      record("on", ["document", type]);
      docHandlers.set(`document|${type}`, handler);
      return () => {
        docHandlers.delete(`document|${type}`);
        record("off", ["document", type]);
      };
    },
    destroy: () => {
      record("destroy", []);
    },
  };
};

export const createFakeHost = (
  blocksOf: (markup: string) => ReadonlyMap<string, string> = () => new Map(),
): FakeHost => {
  const calls: HostCall[] = [];
  const handlers = new Map<string, (target: TargetLike) => void>();
  const docHandlers = new Map<string, (event: DocEventLike) => void>();
  const all = new Map<string, readonly ElementLike[]>();
  return {
    host: {
      ...textOpsOf(calls, all),
      ...treeOpsOf(calls, handlers, docHandlers, blocksOf),
    },
    calls,
    all,
    ops: () => calls.map((call) => call.op),
    listeners: () => [...handlers.keys(), ...docHandlers.keys()],
    fire: (selector, type, target) => {
      handlers.get(`${selector}|${type}`)?.(target);
    },
    fireDocument: (type, event) => {
      docHandlers.get(`document|${type}`)?.(event);
    },
  };
};

export const outlineOf = (): readonly OutlineNode[] => [
  { id: "hr-a", level: 1, text: "第一节" },
  { id: "hr-b", level: 2, text: "小节", children: [{ id: "hr-c", level: 3, text: "细目" }] },
];

export const stateOf = (over: Partial<ReaderState> = {}): ReaderState => ({
  ...initialState("doc.html", "atelier-editorial"),
  blocks: ["hr-a", "hr-b"],
  outline: outlineOf(),
  ...over,
});

export const targetOf = (value: string): TargetLike => ({ value });

/** Captures `unhandledRejection`: `boot`'s pump has no `catch`, so refresh failures leak to the global (known src defect). */
export const captureUnhandled = (): { readonly seen: unknown[]; readonly stop: () => void } => {
  const seen: unknown[] = [];
  const listener = (reason: unknown): void => {
    seen.push(reason);
  };
  process.on("unhandledRejection", listener);
  return {
    seen,
    stop: () => {
      process.off("unhandledRejection", listener);
    },
  };
};

/** Records dispatched intents, forwards to the real store (used to assert "the pump ran the second round"). */
export const recordingStore = (inner: Store, intents: ReaderIntent[]): Store => ({
  ...inner,
  dispatch: (intent) => {
    intents.push(intent);
    inner.dispatch(intent);
  },
});
