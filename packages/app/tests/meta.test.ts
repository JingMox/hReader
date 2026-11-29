// This layer covers the meta panel widget: open/close through the store, delta-only
// writes ({addTags}/{removeTags}/{sourceUrl} — a full `tags` list never leaves),
// in-flight disables, client-side limits, the source-link bridge arm, and the
// `doc.meta` refresh semantics (only while open, only for the current doc at boot level).

import { describe, expect, it } from "vitest";

import { boot } from "../src/boot.ts";
import { createDomHost, type TargetLike } from "../src/dom.ts";
import type { DocMetaReply } from "../src/guard.ts";
import { initialState } from "../src/state.ts";
import { createStore } from "../src/store.ts";
import { COPY } from "../src/widgets/copy.ts";
import { mountMeta, type MetaPanel } from "../src/widgets/meta.ts";
import { createFakeDocument } from "./support/fake-dom.ts";
import { createFakeHost, stateOf, type FakeHost, type HostCall } from "./support/fake-host.ts";
import { flush, harnessOf } from "./support/boot-harness.ts";

const ROOT = "#hr-root";
const PANEL = `${ROOT} #hr-meta-panel`;
const ERROR = `${ROOT} #hr-meta-error`;
const EMPTY = `${ROOT} #hr-meta-empty`;
const TAGS = `${ROOT} #hr-meta-tags`;
const TAG_INPUT = `${ROOT} #hr-meta-tag-input`;
const TAG_HINT = `${ROOT} #hr-meta-tag-hint`;
const LINK = `${ROOT} #hr-meta-source-link`;
const SOURCE_INPUT = `${ROOT} #hr-meta-source-input`;
const SOURCE_CLEAR = `${ROOT} #hr-meta-source-clear`;
const HINT = `${ROOT} #hr-hint`;

interface PendingPost {
  readonly body: Readonly<Record<string, unknown>>;
  readonly resolve: (reply: DocMetaReply) => void;
  readonly reject: (cause: unknown) => void;
}

interface PendingFetch {
  readonly resolve: (reply: DocMetaReply) => void;
  readonly reject: (cause: unknown) => void;
}

interface Rig {
  readonly fake: FakeHost;
  readonly panel: MetaPanel;
  readonly posts: PendingPost[];
  readonly fetches: PendingFetch[];
  readonly intents: string[];
  readonly externals: string[];
}

const replyOf = (over: Partial<DocMetaReply> = {}): DocMetaReply => ({
  tags: [],
  sourceUrl: null,
  createdBy: null,
  savedAt: null,
  ...over,
});

const mount = (over: { withExternal?: boolean } = {}): Rig => {
  const fake = createFakeHost();
  const posts: PendingPost[] = [];
  const fetches: PendingFetch[] = [];
  const intents: string[] = [];
  const externals: string[] = [];
  const panel = mountMeta({
    host: fake.host,
    parent: ROOT,
    fetch: () =>
      new Promise<DocMetaReply>((resolve, reject) => {
        fetches.push({ resolve, reject });
      }),
    post: (body) =>
      new Promise<DocMetaReply>((resolve, reject) => {
        posts.push({ body, resolve, reject });
      }),
    onIntent: (intent) => {
      intents.push(intent.kind);
    },
    ...(over.withExternal === true
      ? {
          openExternal: (url: string) => {
            externals.push(url);
          },
        }
      : {}),
  });
  return { fake, panel, posts, fetches, intents, externals };
};

const texts = (fake: FakeHost, selector: string): readonly string[] =>
  fake.calls
    .filter((call) => call.op === "text" && call.args[0] === selector)
    .map((call) => call.args[1] ?? "");

const lastText = (fake: FakeHost, selector: string): string | undefined =>
  texts(fake, selector).at(-1);

const attrs = (fake: FakeHost, selector: string, name: string): readonly string[] =>
  fake.calls
    .filter((call) => call.op === "attr" && call.args[0] === selector && call.args[1] === name)
    .map((call) => call.args[2] ?? "");

/** The chip li spec as `children` records it: [0] is the text span, [1] the × button. */
interface ChipSpec {
  readonly children?: readonly { readonly attrs?: Record<string, string> }[];
}

const specsOn = (fake: FakeHost, selector: string): readonly ChipSpec[] => {
  const call = fake.calls
    .filter((item) => item.op === "children" && item.args[0] === selector)
    .at(-1);
  return call === undefined ? [] : (JSON.parse(call.args[1] ?? "[]") as ChipSpec[]);
};

const chipRemoveAttr = (spec: ChipSpec, name: string): string | undefined =>
  spec.children?.[1]?.attrs?.[name];

const openPanel = async (rig: Rig): Promise<void> => {
  rig.panel.update(stateOf({ metaOpen: true }));
  await flush();
};

const settle = async (pending: { resolve: (r: DocMetaReply) => void }, reply: DocMetaReply) => {
  pending.resolve(reply);
  await flush();
};

const keyTarget = (key: string, value = ""): TargetLike => ({ key, value });

/** `list[i]` without a `!`: a missing slot is a loud test failure, not a silent undefined. */
const atOf = <T>(list: readonly T[], index: number): T => {
  const item = list[index];
  if (item === undefined) throw new Error(`expected an item at index ${String(index)}`);
  return item;
};

describe("meta widget · open/close and rendering", () => {
  it("should open on metaOpen, fetch once, and render tags + source as text", async () => {
    const rig = mount();
    await openPanel(rig);
    expect(rig.fetches).toHaveLength(1);
    await settle(
      atOf(rig.fetches, 0),
      replyOf({ tags: ["园艺", "保养"], sourceUrl: "https://example.com/m" }),
    );

    expect(attrs(rig.fake, PANEL, "hidden").at(-1)).toBe("<removed>");
    const chips = specsOn(rig.fake, TAGS);
    expect(chips).toHaveLength(2);
    expect(chipRemoveAttr(atOf(chips, 0), "data-hr-meta-tag")).toBe("园艺");
    expect(chipRemoveAttr(atOf(chips, 1), "data-hr-meta-tag")).toBe("保养");
    expect(chipRemoveAttr(atOf(chips, 0), "aria-label")).toBe(`${COPY.metaTagRemove} 园艺`);
    // Source link carries the re-validated href and shows the URL as its text.
    expect(lastText(rig.fake, LINK)).toBe("https://example.com/m");
    expect(attrs(rig.fake, LINK, "href").at(-1)).toBe("https://example.com/m");
    expect(lastText(rig.fake, SOURCE_INPUT)).toBe("https://example.com/m");
    // createdBy / savedAt never render.
    const allTexts = rig.fake.calls.filter((c: HostCall) => c.op === "text").map((c) => c.args[1]);
    expect(allTexts).not.toContain("user");
  });

  it("should show the empty-state hint for an all-empty reply", async () => {
    const rig = mount();
    await openPanel(rig);
    expect(lastText(rig.fake, EMPTY)).toBe(COPY.metaLoading);
    await settle(atOf(rig.fetches, 0), replyOf());
    expect(lastText(rig.fake, EMPTY)).toBe(COPY.metaEmpty);
    expect(attrs(rig.fake, EMPTY, "hidden").at(-1)).toBe("<removed>");
    // The source link stays hidden with no href.
    expect(attrs(rig.fake, LINK, "hidden").at(-1)).toBe("");
  });

  it("should hide a non-empty panel and hide again on close", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf({ tags: ["x"] }));
    expect(attrs(rig.fake, EMPTY, "hidden").at(-1)).toBe("");

    rig.panel.update(stateOf({ metaOpen: false }));
    expect(attrs(rig.fake, PANEL, "hidden").at(-1)).toBe("");
  });

  it("should be a no-op when update reports the same metaOpen value", async () => {
    const rig = mount();
    rig.panel.update(stateOf({ metaOpen: false }));
    expect(rig.fetches).toHaveLength(0);
    await openPanel(rig);
    rig.panel.update(stateOf({ metaOpen: true }));
    expect(rig.fetches).toHaveLength(1);
  });

  it("should dispatch panelClosed on Escape inside either input", async () => {
    const rig = mount();
    await openPanel(rig);
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Escape"));
    rig.fake.fire(SOURCE_INPUT, "keydown", keyTarget("Escape"));
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("a"));
    rig.fake.fire(SOURCE_INPUT, "keydown", keyTarget("b"));
    expect(rig.intents).toEqual(["panelClosed", "panelClosed"]);
  });

  it("should re-render cached meta instantly on reopen, then refresh", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf({ tags: ["缓存"] }));
    rig.panel.update(stateOf({ metaOpen: false }));
    await openPanel(rig);
    // The second open issues a refresh (fetch #2) but the cached reply already rendered.
    expect(rig.fetches).toHaveLength(2);
    const chips = specsOn(rig.fake, TAGS);
    expect(chipRemoveAttr(atOf(chips, 0), "data-hr-meta-tag")).toBe("缓存");
  });

  it("should surface a load failure as the short inline message", async () => {
    const rig = mount();
    await openPanel(rig);
    atOf(rig.fetches, 0).reject(new Error("server said LONG RAW TEXT"));
    await flush();
    expect(lastText(rig.fake, ERROR)).toBe(COPY.metaLoadError);
    const allTexts = rig.fake.calls.map((c) => c.args.join(" "));
    expect(allTexts.join(" ")).not.toContain("LONG RAW TEXT");
  });

  it("should link a plain http URL and keep a credentialed one text-only", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf({ sourceUrl: "http://plain.example/x" }));
    expect(attrs(rig.fake, LINK, "href").at(-1)).toBe("http://plain.example/x");

    // The server contract forbids credentials; if a reply carries one anyway it
    // stays visible as text but never grows an href.
    rig.panel.refresh();
    await settle(atOf(rig.fetches, 1), replyOf({ sourceUrl: "https://user:pw@example.com/" }));
    expect(attrs(rig.fake, LINK, "href").at(-1)).toBe("<removed>");
    expect(lastText(rig.fake, LINK)).toBe("https://user:pw@example.com/");
    expect(attrs(rig.fake, LINK, "hidden").at(-1)).toBe("<removed>");
  });
});

describe("meta widget · tag writes are delta-only", () => {
  it("should send exactly {addTags:[tag]} on Enter and clear the input on success", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf());

    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "  新标签  "));
    expect(rig.posts).toHaveLength(1);
    expect(rig.posts[0]?.body).toEqual({ addTags: ["新标签"] });
    // In-flight: the input is disabled.
    expect(attrs(rig.fake, TAG_INPUT, "disabled").at(-1)).toBe("");

    await settle(atOf(rig.posts, 0), replyOf({ tags: ["新标签"] }));
    expect(attrs(rig.fake, TAG_INPUT, "disabled").at(-1)).toBe("<removed>");
    expect(lastText(rig.fake, TAG_INPUT)).toBe("");
  });

  it("should not send a second add while one is in flight", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf());
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "a"));
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "b"));
    expect(rig.posts).toHaveLength(1);
    await settle(atOf(rig.posts, 0), replyOf({ tags: ["a"] }));
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "b"));
    expect(rig.posts).toHaveLength(2);
    expect(rig.posts[1]?.body).toEqual({ addTags: ["b"] });
  });

  it("should keep the typed tag when the write fails", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf());
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "保留我"));
    atOf(rig.posts, 0).reject(new Error("RAW SERVER TEXT"));
    await flush();
    expect(lastText(rig.fake, ERROR)).toBe(COPY.metaSaveError);
    expect(attrs(rig.fake, TAG_INPUT, "disabled").at(-1)).toBe("<removed>");
    // The typed tag is never cleared — no `text(input, …)` write happened at all.
    expect(texts(rig.fake, TAG_INPUT)).toHaveLength(0);
    const joined = rig.fake.calls.map((c) => c.args.join(" ")).join(" ");
    expect(joined).not.toContain("RAW SERVER TEXT");
  });

  it("should send {removeTags:[tag]} on a chip click and keep the × disabled in flight", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf({ tags: ["a", "b"] }));
    const clickOn = (tag: string | null): TargetLike => ({
      closest: (selector: string) =>
        selector === "[data-hr-meta-tag]" ? { getAttribute: () => tag } : null,
    });
    rig.fake.fire(TAGS, "click", clickOn("a"));
    expect(rig.posts[0]?.body).toEqual({ removeTags: ["a"] });
    // The pending remove keeps its chip disabled on re-render.
    const chips = specsOn(rig.fake, TAGS);
    expect(chipRemoveAttr(atOf(chips, 0), "disabled")).toBe("");
    // A second click on the same tag is a no-op; a different tag still goes.
    rig.fake.fire(TAGS, "click", clickOn("a"));
    rig.fake.fire(TAGS, "click", clickOn("b"));
    expect(rig.posts).toHaveLength(2);
    expect(rig.posts[1]?.body).toEqual({ removeTags: ["b"] });
    // Clicking a non-chip area of the list does nothing.
    rig.fake.fire(TAGS, "click", { closest: () => null });
    await settle(atOf(rig.posts, 0), replyOf({ tags: ["b"] }));
    await settle(atOf(rig.posts, 1), replyOf({ tags: [] }));
    expect(rig.posts).toHaveLength(2);
  });

  it("should drop a stale write reply but still settle its bookkeeping", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf());
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "one"));
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "ignored-by-pending"));
    await settle(atOf(rig.posts, 0), replyOf({ tags: ["one"] }));
    // A write goes out, then a refresh (e.g. a doc.meta event) makes the newer
    // seq; the older write reply landing afterwards must not overwrite it.
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "two"));
    rig.panel.refresh();
    atOf(rig.fetches, 1).resolve(replyOf({ tags: ["one", "newer"] }));
    await flush();
    atOf(rig.posts, 1).resolve(replyOf({ tags: ["one", "two"] }));
    await flush();
    expect(attrs(rig.fake, TAG_INPUT, "disabled").at(-1)).toBe("<removed>");
    const chips = specsOn(rig.fake, TAGS);
    expect(chips.map((chip) => chipRemoveAttr(chip, "data-hr-meta-tag"))).toEqual(["one", "newer"]);
  });

  it("should settle bookkeeping but skip render when a write lands after close", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf());
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "离开"));
    rig.panel.update(stateOf({ metaOpen: false }));
    await settle(atOf(rig.posts, 0), replyOf({ tags: ["离开"] }));
    // The pending flag still settled — the control re-enabled; the hidden panel never re-rendered.
    expect(attrs(rig.fake, TAG_INPUT, "disabled").at(-1)).toBe("<removed>");
    expect(specsOn(rig.fake, TAGS)).toHaveLength(0);
    expect(lastText(rig.fake, ERROR)).toBe("");
  });

  it("should settle bookkeeping but stay silent when a write rejects after close", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf());
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "离开"));
    rig.panel.update(stateOf({ metaOpen: false }));
    atOf(rig.posts, 0).reject(new Error("boom"));
    await flush();
    // Re-enabled bookkeeping ran; the failure message went nowhere — the panel is hidden.
    expect(attrs(rig.fake, TAG_INPUT, "disabled").at(-1)).toBe("<removed>");
    expect(lastText(rig.fake, ERROR)).toBe("");
  });

  it("should send {removeTags:[tag]} even before the first reply lands", async () => {
    const rig = mount();
    await openPanel(rig);
    // No rendered meta yet: the tag list renders as empty and the delta still goes.
    rig.fake.fire(TAGS, "click", {
      closest: (selector: string) =>
        selector === "[data-hr-meta-tag]" ? { getAttribute: () => "幻影" } : null,
    });
    expect(atOf(rig.posts, 0).body).toEqual({ removeTags: ["幻影"] });
    expect(specsOn(rig.fake, TAGS)).toHaveLength(0);
  });
});

describe("meta widget · client-side limits", () => {
  const openWith = async (reply: DocMetaReply): Promise<Rig> => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), reply);
    return rig;
  };

  it("should refuse a 33rd tag with the short hint and no POST", async () => {
    const rig = await openWith(
      replyOf({ tags: Array.from({ length: 32 }, (_, i) => `t${String(i)}`) }),
    );
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "第33个"));
    expect(rig.posts).toHaveLength(0);
    expect(lastText(rig.fake, TAG_HINT)).toBe(COPY.metaTagsFull);
  });

  it("should refuse a 65-code-point tag and accept a 64-code-point tag", async () => {
    const rig = await openWith(replyOf());
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "汉".repeat(65)));
    expect(rig.posts).toHaveLength(0);
    expect(lastText(rig.fake, TAG_HINT)).toBe(COPY.metaTagTooLong);
    // A surrogate pair still counts as one code point.
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "🙂".repeat(64)));
    expect(rig.posts).toHaveLength(1);
  });

  it("should ignore empty and whitespace-only input", async () => {
    const rig = await openWith(replyOf());
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", ""));
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "   "));
    expect(rig.posts).toHaveLength(0);
    // The hint keeps its mount-time empty value — no error shown for a no-op.
    expect(lastText(rig.fake, TAG_HINT)).toBe("");
  });

  it("should treat a missing keydown/blur value as empty input", async () => {
    const rig = await openWith(replyOf());
    // No `value` on the target: Enter is an empty add, Enter/blur on the source
    // field is a no-op against an empty stored URL — nothing reaches POST.
    rig.fake.fire(TAG_INPUT, "keydown", { key: "Enter" });
    rig.fake.fire(SOURCE_INPUT, "keydown", { key: "Enter" });
    rig.fake.fire(SOURCE_INPUT, "blur", {});
    expect(rig.posts).toHaveLength(0);
    expect(lastText(rig.fake, TAG_HINT)).toBe("");
    expect(lastText(rig.fake, ERROR)).toBe("");
  });

  it("should allow a tag add before the first reply lands", async () => {
    const rig = mount();
    await openPanel(rig);
    // `meta` is still undefined — the count check sees zero tags, not 32.
    rig.fake.fire(TAG_INPUT, "keydown", keyTarget("Enter", "早"));
    expect(atOf(rig.posts, 0).body).toEqual({ addTags: ["早"] });
  });
});

describe("meta widget · source URL writes", () => {
  it("should send {sourceUrl} on Enter and on blur, {sourceUrl:null} on 清除", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf());

    rig.fake.fire(SOURCE_INPUT, "keydown", keyTarget("Enter", " https://example.com/a "));
    expect(rig.posts[0]?.body).toEqual({ sourceUrl: "https://example.com/a" });
    await settle(atOf(rig.posts, 0), replyOf({ sourceUrl: "https://example.com/a" }));

    // Blur with a changed value writes too.
    rig.fake.fire(SOURCE_INPUT, "blur", { value: "https://example.com/b" });
    expect(rig.posts[1]?.body).toEqual({ sourceUrl: "https://example.com/b" });
    await settle(atOf(rig.posts, 1), replyOf({ sourceUrl: "https://example.com/b" }));

    rig.fake.fire(SOURCE_CLEAR, "click", {});
    expect(rig.posts[2]?.body).toEqual({ sourceUrl: null });
    await settle(atOf(rig.posts, 2), replyOf());
    // The cleared state hides the link again.
    expect(attrs(rig.fake, LINK, "hidden").at(-1)).toBe("");
  });

  it("should restore the stored URL when the field blurs empty", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf({ sourceUrl: "https://example.com/x" }));
    rig.fake.fire(SOURCE_INPUT, "blur", { value: "   " });
    expect(rig.posts).toHaveLength(0);
    expect(lastText(rig.fake, SOURCE_INPUT)).toBe("https://example.com/x");
    // Same value is a no-op (no POST).
    rig.fake.fire(SOURCE_INPUT, "blur", { value: "https://example.com/x" });
    expect(rig.posts).toHaveLength(0);
  });

  it("should reject a non-http scheme and an over-long URL client-side", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf());
    rig.fake.fire(SOURCE_INPUT, "keydown", keyTarget("Enter", "javascript:alert(1)"));
    rig.fake.fire(SOURCE_INPUT, "keydown", keyTarget("Enter", `https://x/${"a".repeat(2100)}`));
    rig.fake.fire(SOURCE_INPUT, "keydown", keyTarget("Enter", "notaurl"));
    expect(rig.posts).toHaveLength(0);
    expect(lastText(rig.fake, ERROR)).toBe(COPY.metaSourceInvalid);
  });

  it("should disable source controls in flight and skip a concurrent save", async () => {
    const rig = mount();
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf());
    rig.fake.fire(SOURCE_INPUT, "keydown", keyTarget("Enter", "https://a/"));
    expect(attrs(rig.fake, SOURCE_INPUT, "disabled").at(-1)).toBe("");
    expect(attrs(rig.fake, SOURCE_CLEAR, "disabled").at(-1)).toBe("");
    rig.fake.fire(SOURCE_INPUT, "blur", { value: "https://b/" });
    rig.fake.fire(SOURCE_CLEAR, "click", {});
    expect(rig.posts).toHaveLength(1);
    await settle(atOf(rig.posts, 0), replyOf({ sourceUrl: "https://a/" }));
    expect(attrs(rig.fake, SOURCE_INPUT, "disabled").at(-1)).toBe("<removed>");
    // A failed save still re-enables the controls.
    rig.fake.fire(SOURCE_INPUT, "keydown", keyTarget("Enter", "https://c/"));
    atOf(rig.posts, 1).reject(new Error("boom"));
    await flush();
    expect(attrs(rig.fake, SOURCE_CLEAR, "disabled").at(-1)).toBe("<removed>");
    expect(lastText(rig.fake, ERROR)).toBe(COPY.metaSaveError);
  });
});

describe("meta widget · source link routing", () => {
  const openWithLink = async (withExternal: boolean, sourceUrl: string | null): Promise<Rig> => {
    const rig = mount({ withExternal });
    await openPanel(rig);
    await settle(atOf(rig.fetches, 0), replyOf({ sourceUrl }));
    return rig;
  };

  it("should reroute the click through openExternal when the dep exists (desktop)", async () => {
    const rig = await openWithLink(true, "https://example.com/src");
    let prevented = 0;
    rig.fake.fire(LINK, "click", {
      preventDefault: () => {
        prevented += 1;
      },
    });
    expect(rig.externals).toEqual(["https://example.com/src"]);
    expect(prevented).toBe(1);
  });

  it("should let the _blank default carry the click when openExternal is absent (browser)", async () => {
    const rig = await openWithLink(false, "https://example.com/src");
    rig.fake.fire(LINK, "click", {});
    expect(rig.externals).toHaveLength(0);
  });

  it("should never route or link a hostile sourceUrl", async () => {
    const rig = await openWithLink(true, "javascript:alert(1)");
    let prevented = 0;
    rig.fake.fire(LINK, "click", {
      preventDefault: () => {
        prevented += 1;
      },
    });
    expect(rig.externals).toHaveLength(0);
    expect(prevented).toBe(0);
    // No href was ever set — the URL shows as plain text only.
    expect(attrs(rig.fake, LINK, "href").at(-1)).toBe("<removed>");
    expect(lastText(rig.fake, LINK)).toBe("javascript:alert(1)");
  });

  it("should not route a click while no source is stored", async () => {
    const rig = await openWithLink(true, null);
    rig.fake.fire(LINK, "click", {});
    expect(rig.externals).toHaveLength(0);
  });

  it("should not route a click before the first reply lands", async () => {
    const rig = mount({ withExternal: true });
    await openPanel(rig);
    // `meta` is still undefined — even with the bridge dep the click is a no-op.
    rig.fake.fire(LINK, "click", {});
    expect(rig.externals).toHaveLength(0);
  });
});

describe("meta widget · refresh semantics", () => {
  it("should no-op refresh while closed", () => {
    const rig = mount();
    rig.panel.refresh();
    expect(rig.fetches).toHaveLength(0);
  });

  it("should drop a reply that lands after close", async () => {
    const rig = mount();
    await openPanel(rig);
    rig.panel.update(stateOf({ metaOpen: false }));
    atOf(rig.fetches, 0).resolve(replyOf({ tags: ["迟到的"] }));
    await flush();
    // The hidden panel never re-rendered — last chips call is the mount-time empty.
    expect(specsOn(rig.fake, TAGS)).toHaveLength(0);
    expect(lastText(rig.fake, ERROR)).toBe("");
  });

  it("should ignore a refresh reject that lands after close", async () => {
    const rig = mount();
    await openPanel(rig);
    rig.panel.update(stateOf({ metaOpen: false }));
    atOf(rig.fetches, 0).reject(new Error("boom"));
    await flush();
    expect(lastText(rig.fake, ERROR)).toBe("");
  });
});

describe("meta panel · store + boot wiring", () => {
  it("should make the search and meta panels mutually exclusive", () => {
    const store = createStore(initialState("doc.html", "atelier-editorial"));
    store.dispatch({ kind: "searchOpened" });
    expect(store.get().searchOpen).toBe(true);
    store.dispatch({ kind: "metaOpened" });
    expect(store.get().metaOpen).toBe(true);
    expect(store.get().searchOpen).toBe(false);
    // Opening search while meta is open flips it back; a repeat intent is a no-op.
    store.dispatch({ kind: "searchOpened" });
    expect(store.get().metaOpen).toBe(false);
    expect(store.get().searchOpen).toBe(true);
    const same = store.get();
    store.dispatch({ kind: "searchOpened" });
    expect(store.get()).toBe(same);
    store.dispatch({ kind: "metaOpened" });
    store.dispatch({ kind: "metaOpened" });
    expect(store.get().metaOpen).toBe(true);
    // panelClosed clears it like the search panel.
    store.dispatch({ kind: "panelClosed" });
    expect(store.get().metaOpen).toBe(false);
  });

  it("should refetch on a doc.meta event for the current doc, only while open", async () => {
    const h = harnessOf(true);
    const fetches: number[] = [];
    const metaReply = replyOf({ tags: ["经线"] });
    const booted = boot({
      ...h.deps,
      meta: {
        fetch: () => {
          fetches.push(1);
          return Promise.resolve(metaReply);
        },
        post: () => Promise.resolve(metaReply),
      },
    });
    h.emit({ id: 1, type: "doc.meta", payload: { docId: "doc.html" } });
    await flush();
    expect(fetches).toHaveLength(0);

    h.store.dispatch({ kind: "metaOpened" });
    await flush();
    expect(fetches).toHaveLength(1);
    h.emit({ id: 2, type: "doc.meta", payload: { docId: "doc.html" } });
    await flush();
    expect(fetches).toHaveLength(2);
    // Another doc's event never reaches the panel.
    h.emit({ id: 3, type: "doc.meta", payload: { docId: "other.html" } });
    h.emit({ id: 4, type: "doc.meta", payload: {} });
    await flush();
    expect(fetches).toHaveLength(2);
    booted.destroy();
  });

  it("should write the unavailable hint when the meta dep is absent", async () => {
    const h = harnessOf(true);
    const booted = boot(h.deps);
    // The fallback lives in dispatchIntent — the statusbar button click is its real path.
    h.fake.fire(`${ROOT} #hr-meta-btn`, "click", {});
    await flush();
    expect(lastText(h.fake, HINT)).toBe(COPY.metaUnavailable);
    booted.destroy();
  });
});

describe("meta widget · focus snapshot on open (fake-dom truth)", () => {
  /** Mount the widget on a real `createDomHost` over the fake document — every selector gets a real element. */
  const mountDomMeta = (
    doc: ReturnType<typeof createFakeDocument>,
    over: { external?: (url: string) => void } = {},
  ) => {
    const root = doc.element("div");
    const panel = doc.element("div");
    const tagInput = doc.element("input");
    const sourceInput = doc.element("input");
    const link = doc.element("a");
    const parts: readonly (readonly [string, ReturnType<typeof doc.element>])[] = [
      [ROOT, root],
      [PANEL, panel],
      [`${ROOT} #hr-meta-title`, doc.element("h3")],
      [ERROR, doc.element("p")],
      [EMPTY, doc.element("p")],
      [`${ROOT} #hr-meta-tags-title`, doc.element("h4")],
      [TAGS, doc.element("ul")],
      [TAG_INPUT, tagInput],
      [TAG_HINT, doc.element("p")],
      [`${ROOT} #hr-meta-source-title`, doc.element("h4")],
      [LINK, link],
      [SOURCE_INPUT, sourceInput],
      [SOURCE_CLEAR, doc.element("button")],
    ];
    for (const [selector, element] of parts) doc.bySelector.set(selector, element);
    doc.bySelectorAll.set(`${PANEL} input, ${PANEL} button, ${PANEL} a`, [tagInput, sourceInput]);
    const store = createStore(stateOf());
    const widget = mountMeta({
      host: createDomHost(doc),
      parent: ROOT,
      fetch: () => Promise.resolve(replyOf({ sourceUrl: "https://example.com/src" })),
      post: () => Promise.resolve(replyOf()),
      onIntent: (intent) => {
        store.dispatch(intent);
      },
      ...(over.external === undefined ? {} : { openExternal: over.external }),
    });
    store.subscribe((next) => {
      widget.update(next);
    });
    return { store, widget, panel, tagInput, sourceInput, link };
  };

  it("should snapshot activeElement on open and blur panel focusables on close", async () => {
    const doc = createFakeDocument();
    const { store, panel, tagInput } = mountDomMeta(doc);

    const before = doc.element("button");
    before.focus?.();
    store.dispatch({ kind: "metaOpened" });
    await flush();
    expect(doc.activeElement).toBe(tagInput);

    store.dispatch({ kind: "panelClosed" });
    // The pre-open element gets focus back, and the hidden input released it.
    expect(doc.activeElement).toBe(before);
    expect(doc.activeElement).not.toBe(tagInput);
    expect(panel.getAttribute("hidden")).toBe("");
  });

  it("should forward preventDefault to the real event when routing the link click", async () => {
    const doc = createFakeDocument();
    const externals: string[] = [];
    const { store, link } = mountDomMeta(doc, {
      external: (url) => {
        externals.push(url);
      },
    });
    store.dispatch({ kind: "metaOpened" });
    await flush();

    let prevented = 0;
    link.fire("click", link, {
      preventDefault: () => {
        prevented += 1;
      },
    });
    // The widget's target.preventDefault() must reach the real event through the host adapter.
    expect(externals).toEqual(["https://example.com/src"]);
    expect(prevented).toBe(1);
  });
});
