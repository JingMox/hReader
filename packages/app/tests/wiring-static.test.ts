// Static wiring cross-check: template, source and styles are three independent sources of truth; any side changed
// without the others catching up must go red here. Rules are layered by **element nature**: zero-reference static
// titles/labels rightly have no write point (not a defect), but a zero-reference button/input/select is always missing wiring — exactly how the `#hr-diff-accept` kind of dead button could sneak past "zero-reference = pass".
//
// ① Every id referenced by `src` must exist in the template and appear in `REQUIRED_ANCHORS` (prevents source pointing at air after a template rename).
// ② Every id in `REQUIRED_ANCHORS` except `CONTAINER_ANCHORS` must have a write point or event binding (prevents the list self-certifying).
// ③ Every **interactive element** in the template (button/input/select/textarea/a[href]; `<input type="hidden">` does not count —
//    users cannot see it) must have a bound write point, or carry a `disabled`/`aria-disabled` declaration (catches dead controls).
//    One-line criterion: visible + clickable + no `disabled`/`aria-disabled` declaration = dead control.
//    A declaration is an explicit deferral, not a pass: a control neither wired nor visibly "not usable yet" is a defect.
// ④ Every class name hung by `host.cls` must have a rule in `styles.css` (catches "class attached but nothing paints it").

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CONTAINER_ANCHORS, REQUIRED_ANCHORS } from "../src/anchors.ts";

const APP_DIR = join(import.meta.dirname, "..");
const SRC_DIR = join(APP_DIR, "src");
const TEMPLATE = readFileSync(join(APP_DIR, "static/index.html"), "utf8");
const STYLES = readFileSync(join(APP_DIR, "static/styles.css"), "utf8");

/** Recursively collects .ts under src: the source-side facts only count these files; the tests themselves do not count. */
const sourceFilesOf = (dir: string): readonly string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFilesOf(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });

const SOURCE = sourceFilesOf(SRC_DIR)
  .map((file) => readFileSync(file, "utf8"))
  .join("\n");

const idsIn = (text: string): readonly string[] =>
  [...text.matchAll(/#hr-[\w-]+/g)].map((match) => match[0]);

const templateIds = new Set(
  [...TEMPLATE.matchAll(/\bid="(hr-[\w-]+)"/g)].flatMap((match) =>
    match[1] === undefined ? [] : [`#${match[1]}`],
  ),
);

/** Selector constants: an indirection like `const ROOT = "#hr-root"` in source also counts as "has a write point". */
const namedSelectors = new Map(
  [...SOURCE.matchAll(/const\s+([A-Z][A-Z0-9_]*)\s*=\s*("[^"]*"|`[^`]*`);/g)].flatMap((match) =>
    match[1] === undefined || match[2] === undefined ? [] : [[match[1], idsIn(match[2])] as const],
  ),
);

/** First arg of `host.<write op>(`: a literal (template string/double-quoted) or a constant name pointing at a literal. */
const boundIds = new Set(
  [
    ...SOURCE.matchAll(
      /host\.(?:on|text|children|attr|cls)\(\s*(?:"([^"]*)"|`([^`]*)`|([A-Z][A-Z0-9_]*))/g,
    ),
  ].flatMap((match) => {
    const literal = match[1] ?? match[2];
    const own = literal === undefined ? [] : idsIn(literal);
    // A "container as prefix" like `${ROOT} #hr-notes` is also a real write point: the container itself needs no separate write.
    const interpolated = (literal ?? "").matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g);
    return [
      ...own,
      ...[...interpolated].flatMap((piece) =>
        piece[1] === undefined ? [] : (namedSelectors.get(piece[1]) ?? []),
      ),
      ...(match[3] === undefined ? [] : (namedSelectors.get(match[3]) ?? [])),
    ];
  }),
);

const referencedIds = new Set(idsIn(SOURCE));

interface TemplateTag {
  readonly attrs: string;
  readonly id: string | undefined;
  readonly tag: string;
}

const tagsOf = (html: string): readonly TemplateTag[] =>
  [...html.matchAll(/<([a-z][a-z0-9]*)([^>]*)>/g)].map((match) => ({
    tag: match[1] ?? "",
    attrs: match[2] ?? "",
    id: /\bid="([^"]+)"/.exec(match[2] ?? "")?.[1],
  }));

const INTERACTIVE_TAGS: readonly string[] = ["button", "input", "select", "textarea"];

/** `<input type="hidden">` is an input at the tag level but does not exist for the user: it is not an interactive control at all, so ③ skips it. */
const isHiddenInput = (tag: TemplateTag): boolean =>
  tag.tag === "input" && /\btype\s*=\s*["']?hidden/i.test(tag.attrs);

const isInteractive = (tag: TemplateTag): boolean =>
  (INTERACTIVE_TAGS.includes(tag.tag) && !isHiddenInput(tag)) ||
  (tag.tag === "a" && /\shref=/.test(tag.attrs));

/** `disabled` / `aria-disabled="true"` is the author's declaration of "this control is not wired yet" — it passes;
 *  only undeclared-and-unbound controls count as dead. A11y attributes get the same standing as visual state: screen-reader users also read "unavailable". */
const isDeferred = (tag: TemplateTag): boolean =>
  /\sdisabled(?:[\s=/>]|$)/.test(tag.attrs) || /\baria-disabled\s*=\s*["']?true/i.test(tag.attrs);

describe("static wiring · source references → template + anchor list", () => {
  it("should point every id the source references at a template element listed in REQUIRED_ANCHORS", () => {
    const violations = [...referencedIds].flatMap((id) => {
      const shared = REQUIRED_ANCHORS.includes(id);
      const inTemplate = templateIds.has(id);
      if (shared && inTemplate) return [];
      const reasons = [
        ...(inTemplate ? [] : ["not in template"]),
        ...(shared ? [] : ["missing REQUIRED_ANCHORS entry"]),
      ];
      return [`${id}: ${reasons.join(" + ")}`];
    });

    expect(violations).toEqual([]);
  });
});

describe("static wiring · anchor list → write points", () => {
  it("should give every non-container REQUIRED_ANCHORS entry a host write point or event binding", () => {
    const unbound = REQUIRED_ANCHORS.filter((id) => !CONTAINER_ANCHORS.includes(id))
      .filter((id) => !boundIds.has(id) || !templateIds.has(id))
      .map((id) => (templateIds.has(id) ? `${id}: no host write point` : `${id}: not in template`));

    expect(unbound).toEqual([]);
  });
});

describe("static wiring · interactive elements → bound write points", () => {
  it("should bind every interactive template element to a host write point", () => {
    const dead = tagsOf(TEMPLATE)
      .filter(isInteractive)
      .filter((tag) => !isDeferred(tag))
      .flatMap((tag) => (tag.id !== undefined && boundIds.has(`#${tag.id}`) ? [] : [tag]))
      .map(
        (tag) =>
          `<${tag.tag} id="${tag.id ?? "<no id>"}">: no host binding and not disabled (dead control)`,
      );

    expect(dead).toEqual([]);
  });
});

describe("static wiring · host.cls class names ↔ styles.css", () => {
  it("should style every class the source toggles", () => {
    const namedClasses = new Map(
      [...SOURCE.matchAll(/const\s+([A-Z][A-Z0-9_]*)\s*=\s*"([^"]+)"/g)].flatMap((match) =>
        match[1] === undefined || match[2] === undefined ? [] : [[match[1], match[2]] as const],
      ),
    );
    const classNames = [
      ...SOURCE.matchAll(/host\.cls\([\s\S]{0,200}?,\s*(?:"([^"]+)"|([A-Z][A-Z0-9_]*))/g),
    ].flatMap((match) => {
      const literal = match[1];
      const resolved = match[2] === undefined ? undefined : namedClasses.get(match[2]);
      return literal ?? resolved ?? [];
    });
    const missing = classNames.filter((name) => !STYLES.includes(`.${name}`));

    expect([...new Set(missing)]).toEqual([]);
  });
});
