// Adversarial coverage for the reader's meta panel: every XSS_PAYLOADS entry as a tag
// value, and hostile source URLs (javascript:/data:/file:/credentialed http) — the
// server rejects them anyway, but a reply carrying one must never produce a link or
// grow elements. The widget's recorded `children`/`attr`/`text` writes are
// materialized into DomNodeLike trees and judged by assertNoElementsFromData:
// tag text lands as literal text nodes only.

import { describe, expect, it } from "vitest";

import type { NodeSpec } from "../../packages/app/src/dom.ts";
import type { DocMetaReply } from "../../packages/app/src/guard.ts";
import { mountMeta } from "../../packages/app/src/widgets/meta.ts";
import {
  createFakeHost,
  stateOf,
  type FakeHost,
} from "../../packages/app/tests/support/fake-host.ts";
import {
  assertNoElementsFromData,
  type DomContainerLike,
  type DomNodeLike,
} from "./no-elements-from-data.ts";
import { XSS_PAYLOADS } from "./xss.ts";

const ROOT = "#hr-root";
const TAGS = `${ROOT} #hr-meta-tags`;
const LINK = `${ROOT} #hr-meta-source-link`;

const replyOf = (over: Partial<DocMetaReply>): DocMetaReply => ({
  tags: [],
  sourceUrl: null,
  createdBy: null,
  savedAt: null,
  ...over,
});

interface Rig {
  readonly fake: FakeHost;
}

const mount = (reply: DocMetaReply): Rig => {
  const fake = createFakeHost();
  const panel = mountMeta({
    host: fake.host,
    parent: ROOT,
    fetch: () => Promise.resolve(reply),
    post: () => Promise.resolve(reply),
    onIntent: () => undefined,
  });
  panel.update(stateOf({ metaOpen: true }));
  return { fake };
};

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

/** Materialize the widget's NodeSpec writes into checkable DOM-ish nodes: text becomes a real text node before the element children, exactly like `paint` does. */
const nodeOf = (spec: NodeSpec): DomNodeLike => ({
  nodeType: 1,
  tagName: spec.tag.toUpperCase(),
  attributes: Object.entries(spec.attrs ?? {}).map(([name, value]) => ({ name, value })),
  childNodes: [
    ...(spec.text === undefined
      ? []
      : [{ nodeType: 3, nodeValue: spec.text } satisfies DomNodeLike]),
    ...(spec.children ?? []).map(nodeOf),
  ],
});

const chipsRendered = (fake: FakeHost): readonly DomNodeLike[] => {
  const call = fake.calls.filter((item) => item.op === "children" && item.args[0] === TAGS).at(-1);
  if (call === undefined) return [];
  const specs = JSON.parse(call.args[1] ?? "[]") as NodeSpec[];
  return specs.map(nodeOf);
};

const container = (children: readonly DomNodeLike[]): DomContainerLike => ({
  childNodes: children,
});

/** The link element as the widget left it: `attr` writes replayed (a "<removed>" arg means the attribute is absent), the text write is its content. */
const linkNode = (fake: FakeHost): DomNodeLike => {
  const attrs = new Map<string, string>();
  let text = "";
  for (const call of fake.calls) {
    if (call.args[0] !== LINK) continue;
    if (call.op === "attr") {
      const value = call.args[2];
      if (value === "<removed>") attrs.delete(call.args[1] ?? "");
      else attrs.set(call.args[1] ?? "", value ?? "");
    }
    if (call.op === "text") text = call.args[1] ?? "";
  }
  return {
    nodeType: 1,
    tagName: "A",
    attributes: [...attrs.entries()].map(([name, value]) => ({ name, value })),
    childNodes: [{ nodeType: 3, nodeValue: text }],
  };
};

const linkText = (fake: FakeHost): string =>
  fake.calls
    .filter((call) => call.op === "text" && call.args[0] === LINK)
    .map((call) => call.args[1] ?? "")
    .at(-1) ?? "";

describe("meta panel · XSS payloads as tag values", () => {
  it.each(XSS_PAYLOADS.map((entry) => [entry.id, entry.payload] as const))(
    "should render tag %s as literal text and grow no elements",
    async (_id, payload) => {
      const rig = mount(replyOf({ tags: [payload] }));
      await flush();
      // One chip: the payload text node plus the × button text — nothing else.
      assertNoElementsFromData(container(chipsRendered(rig.fake)), [payload, "×"]);
    },
  );

  it("should render a batch of hostile tags in one reply, each as text only", async () => {
    const payloads = XSS_PAYLOADS.map((entry) => entry.payload);
    const rig = mount(replyOf({ tags: payloads }));
    await flush();
    const expected = payloads.flatMap((payload) => [payload, "×"]);
    assertNoElementsFromData(container(chipsRendered(rig.fake)), expected);
  });
});

describe("meta panel · hostile source URLs never become links", () => {
  const BAD_URLS: readonly string[] = [
    "javascript:alert(1)",
    "javascript%3Aalert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "vbscript:msgbox(1)",
    "https://user:pw@example.com/",
    "https://user@example.com/",
    "notaurl",
  ];

  it.each(BAD_URLS.map((url) => [url] as const))(
    "should show %s as text with no href and no dangerous element",
    async (url) => {
      const rig = mount(replyOf({ sourceUrl: url }));
      await flush();
      const node = linkNode(rig.fake);
      // The checker walks the link with its real attribute list: a javascript:/data:
      // href would be a violation — the widget must not have written one at all.
      assertNoElementsFromData(container([node]), [url]);
      const href = [...(node.attributes ?? [])].find((attr) => attr.name === "href");
      expect(href, `${url} must not produce an href`).toBeUndefined();
    },
  );

  it("should set href only for a re-validated credential-free http(s) URL", async () => {
    const rig = mount(replyOf({ sourceUrl: "https://example.com/path?q=1" }));
    await flush();
    const node = linkNode(rig.fake);
    const href = [...(node.attributes ?? [])].find((attr) => attr.name === "href");
    expect(href?.value).toBe("https://example.com/path?q=1");
    expect(linkText(rig.fake)).toBe("https://example.com/path?q=1");
    // target/rel survive — the checker confirms no dangerous scheme or element anyway.
    assertNoElementsFromData(container([node]), ["https://example.com/path?q=1"]);
  });
});
