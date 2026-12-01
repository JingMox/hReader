// This layer tests: `store`'s three contracts — same reference does not notify, no notify after unsubscribe, multiple subscribers in registration order.

import { describe, expect, it, vi } from "vitest";

import { createStore } from "../src/store.ts";
import { stateOf } from "./support/fake-host.ts";

const storeAt = (activeId: string) => createStore(stateOf({ activeId, blocks: ["hr-a", "hr-b"] }));

describe("store · no notification", () => {
  it("should return the initial state and not notify for a no-op intent", () => {
    const store = storeAt("hr-b");
    const listener = vi.fn();
    store.subscribe(listener);

    store.dispatch({ kind: "move", delta: 1 }); // already on the last block

    expect(store.get().activeId).toBe("hr-b");
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("store · notification order", () => {
  it("should notify subscribers in registration order", () => {
    const store = storeAt("hr-a");
    const seen: string[] = [];
    store.subscribe(() => seen.push("first"));
    store.subscribe(() => seen.push("second"));

    store.dispatch({ kind: "move", delta: 1 });

    expect(seen).toEqual(["first", "second"]);
  });
});

describe("store · unsubscribe", () => {
  it("should stop notifying after unsubscribe", () => {
    const store = storeAt("hr-a");
    const listener = vi.fn();
    const off = store.subscribe(listener);
    off();

    store.dispatch({ kind: "move", delta: 1 });

    expect(listener).not.toHaveBeenCalled();
  });

  it("should survive a subscriber unsubscribing during notification", () => {
    const store = storeAt("hr-a");
    const second = vi.fn();
    const offFirst = store.subscribe(() => {
      offFirst();
    });
    store.subscribe(second);

    store.dispatch({ kind: "move", delta: 1 });

    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe("store · state handed out", () => {
  it("should hand the new state to listeners", () => {
    const store = storeAt("hr-a");
    const listener = vi.fn();
    store.subscribe(listener);

    store.dispatch({ kind: "conn", conn: "live" });

    const seen: unknown = listener.mock.calls[0]?.[0];
    expect(seen).toMatchObject({ conn: "live" });
  });
});
