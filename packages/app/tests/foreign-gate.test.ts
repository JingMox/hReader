// This layer: the foreign widget's per-member judgment the call-sequence pins don't reach —
// banner join separators and attribute writes on failure paths, the pending/serialize gates for
// the three write channels (permissions, normalize, theme), sandbox guards that must stay inert
// for non-foreign and non-permissioned docs, and listener lifecycle accounting. Behaviour-level
// coverage lives in foreign.test.ts / foreign-annotate*.test.ts.

import { describe, expect, it } from "vitest";

import {
  mountForeign,
  type DocPermissions,
  type ForeignDeps,
  type PermissionPatch,
} from "../src/widgets/foreign.ts";
import { COPY } from "../src/widgets/copy.ts";
import { flush } from "./support/boot-harness.ts";
import { createFakeHost, type FakeHost } from "./support/fake-host.ts";

const ROOT = "#hr-root";
const BANNER = `${ROOT} #hr-foreign`;
const TEXT = `${ROOT} #hr-foreign-text`;
const ACTION = `${ROOT} #hr-foreign-action`;
const ERROR = `${ROOT} #hr-foreign-error`;
const FRAME = `${ROOT} #hr-foreign-frame`;
const PERMS = `${ROOT} #hr-perms`;
const PERM_SCRIPTS = `${ROOT} #hr-perm-scripts`;
const PERM_NETWORK = `${ROOT} #hr-perm-network`;
const THEME_SELECT = `${ROOT} #hr-theme-select`;

const permsOf = (over: Partial<DocPermissions> = {}): DocPermissions => ({
  scripts: false,
  network: false,
  scriptsSource: "doc",
  networkSource: "doc",
  modes: { scripts: "per-doc", network: "per-doc" },
  ...over,
});

const attrsOf = (fake: FakeHost, selector: string, name: string): readonly string[] =>
  fake.calls
    .filter((call) => call.op === "attr" && call.args[0] === selector && call.args[1] === name)
    .map((call) => call.args[2] ?? "");

const lastText = (fake: FakeHost, selector: string): string | undefined =>
  fake.calls
    .filter((call) => call.op === "text" && call.args[0] === selector)
    .map((call) => call.args[1] ?? "")
    .at(-1);

const depsOf = (fake: FakeHost, over: Partial<ForeignDeps> = {}): ForeignDeps => ({
  host: fake.host,
  parent: ROOT,
  docId: "外 文档.html",
  info: { cls: "foreign", scripts: true, permissions: permsOf() },
  setPermissions: (patch: PermissionPatch) => Promise.resolve({ ...permsOf(), ...patch }),
  normalize: () => Promise.resolve(),
  theme: undefined,
  ...over,
});

const themeOf = (applied: string[] = []) => ({
  themes: ["plain", "contrast"],
  current: "plain",
  apply: (id: string) => {
    applied.push(id);
    return Promise.resolve();
  },
});

describe("foreign · banner wording details", () => {
  it("should join the banner's dimension notes with the middot separator", () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        info: {
          cls: "foreign",
          scripts: true,
          permissions: permsOf({ scripts: true, network: true }),
        },
      }),
    );

    // banner + scriptsOn + networkOn: three parts readable only because " · " splits them.
    expect(lastText(fake, TEXT)).toContain(" · ");
  });

  it("should paint the toggle title hint from the on-state for per-doc mode", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake));

    // The title copy promises what a click would do — it must name the dimension's own action.
    expect(attrsOf(fake, PERM_SCRIPTS, "title").at(-1)).toContain("为本文档");
    expect(attrsOf(fake, PERM_SCRIPTS, "title").at(-1)).toContain("开启");
  });

  it("should mark the pressed state of a granted toggle in aria-pressed", async () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        setPermissions: (patch) => Promise.resolve(permsOf({ scripts: patch.scripts === true })),
      }),
    );

    fake.fire(PERM_SCRIPTS, "click", {});
    await flush();

    expect(attrsOf(fake, PERM_SCRIPTS, "aria-pressed").at(-1)).toBe("true");
  });

  it("should keep the action slot visible while the document grants a per-doc decision", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake));

    expect(attrsOf(fake, ACTION, "hidden")).toEqual(["<removed>"]);
  });
});

describe("foreign · failure paths must re-show the banner", () => {
  it("should write the banner un-hide attribute again when a write fails", async () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake, { setPermissions: () => Promise.reject(new Error("权限写入失败")) }));

    fake.fire(PERM_SCRIPTS, "click", {});
    await flush();

    // Mount already un-hid once; the failure path writes it again — a banner left hidden on
    // error would swallow the message.
    expect(attrsOf(fake, BANNER, "hidden")).toEqual(["<removed>", "<removed>"]);
  });

  it("should un-hide the banner when pulling a self-navigating frame back", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake));

    fake.fire(FRAME, "load", {});
    fake.fire(FRAME, "load", {});

    expect(attrsOf(fake, BANNER, "hidden")).toEqual(["<removed>", "<removed>"]);
  });
});

describe("foreign · self-navigation gate with no permission view", () => {
  it("should still pull the frame back when the info carries no permissions", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake, { info: { cls: "foreign", scripts: true } }));

    fake.fire(FRAME, "load", {});
    fake.fire(FRAME, "load", {});

    expect(lastText(fake, ERROR)).toBe(COPY.foreignNavBlocked);
    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe("/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html");
  });
});

describe("foreign · write serialization gates", () => {
  it("should not reload when the confirmed view matches the effective one", async () => {
    const fake = createFakeHost();
    // The server confirms the same combo: nothing effective changed → no frame reload.
    mountForeign(depsOf(fake, { setPermissions: () => Promise.resolve(permsOf()) }));

    fake.fire(PERM_SCRIPTS, "click", {});
    await flush();

    expect(attrsOf(fake, FRAME, "src")).toEqual(["/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html"]);
  });

  it("should repaint the chrome even when the write does not change the combo", async () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        info: {
          cls: "foreign",
          scripts: true,
          permissions: permsOf({ scripts: true }),
        },
        // Server confirms the same effective bit but reports the dimension as globally
        // controlled: no reload, yet the toggle must repaint to its disabled state.
        setPermissions: () =>
          Promise.resolve(
            permsOf({ scripts: true, modes: { scripts: "allow", network: "per-doc" } }),
          ),
      }),
    );

    fake.fire(PERM_SCRIPTS, "click", {});
    await flush();

    expect(attrsOf(fake, FRAME, "src")).toEqual(["/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html"]);
    expect(attrsOf(fake, PERM_SCRIPTS, "disabled").at(-1)).toBe("");
  });

  it("should ignore a second action click while normalize is in flight", async () => {
    const fake = createFakeHost();
    let calls = 0;
    let release: () => void = () => undefined;
    mountForeign(
      depsOf(fake, {
        info: { cls: "normalizable", scripts: false },
        normalize: () => {
          calls += 1;
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        },
      }),
    );

    fake.fire(ACTION, "click", {});
    fake.fire(ACTION, "click", {});
    release();
    await flush();

    expect(calls).toBe(1);
  });

  it("should accept a fresh normalize click after the first one settles", async () => {
    const fake = createFakeHost();
    let calls = 0;
    mountForeign(
      depsOf(fake, {
        info: { cls: "normalizable", scripts: false },
        normalize: () => {
          calls += 1;
          return Promise.resolve();
        },
      }),
    );

    fake.fire(ACTION, "click", {});
    await flush();
    fake.fire(ACTION, "click", {});
    await flush();

    expect(calls).toBe(2);
  });

  it("should ignore the action entirely on a foreign doc without a permissions view", () => {
    const fake = createFakeHost();
    const asked: PermissionPatch[] = [];
    mountForeign(
      depsOf(fake, {
        info: { cls: "foreign", scripts: true },
        setPermissions: (patch) => {
          asked.push(patch);
          return Promise.resolve(permsOf());
        },
      }),
    );

    // Nothing to patch against: the click is a no-op, not a crash.
    fake.fire(ACTION, "click", {});

    expect(asked).toEqual([]);
  });

  it("should not POST when a toggle is under global control", async () => {
    const fake = createFakeHost();
    const asked: PermissionPatch[] = [];
    mountForeign(
      depsOf(fake, {
        info: {
          cls: "foreign",
          scripts: true,
          permissions: permsOf({
            modes: { scripts: "allow", network: "per-doc" },
          }),
        },
        setPermissions: (patch) => {
          asked.push(patch);
          return Promise.resolve(permsOf());
        },
      }),
    );

    // `disabled` is presentation; this is the logic-layer gate for the same rule.
    fake.fire(PERM_SCRIPTS, "click", {});
    await flush();

    expect(asked).toEqual([]);
  });
});

describe("foreign · per-doc toggles are the only paint target", () => {
  it("should not write toggle state for a normalizable doc even if permissions ride along", () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        info: {
          cls: "normalizable",
          scripts: false,
          permissions: permsOf(),
        },
      }),
    );

    // The statusbar toggles are a foreign-only surface: no text/attr writes at all.
    expect(lastText(fake, PERM_SCRIPTS)).toBeUndefined();
    expect(lastText(fake, PERM_NETWORK)).toBeUndefined();
    expect(attrsOf(fake, PERM_SCRIPTS, "data-on")).toEqual([]);
    expect(attrsOf(fake, PERMS, "hidden")).toEqual([""]);
  });
});

describe("foreign · theme write lifecycle", () => {
  it("should apply the chosen theme and reload the frame", async () => {
    const fake = createFakeHost();
    const applied: string[] = [];
    mountForeign(depsOf(fake, { theme: themeOf(applied) }));

    fake.fire(THEME_SELECT, "change", { value: "contrast" });
    await flush();

    expect(applied).toEqual(["contrast"]);
    expect(attrsOf(fake, FRAME, "src").at(-1)).toContain("?r=");
  });

  it("should ignore an empty or unchanged select value", async () => {
    const fake = createFakeHost();
    const applied: string[] = [];
    mountForeign(depsOf(fake, { theme: themeOf(applied) }));

    fake.fire(THEME_SELECT, "change", { value: "" });
    fake.fire(THEME_SELECT, "change", { value: "plain" });
    fake.fire(THEME_SELECT, "change", {});
    await flush();

    expect(applied).toEqual([]);
    // A rejected change snaps the select back to the current theme.
    expect(attrsOf(fake, THEME_SELECT, "value").at(-1)).toBe("plain");
  });

  it("should serialize a second change while a theme write is in flight", async () => {
    const fake = createFakeHost();
    const applied: string[] = [];
    let release: () => void = () => undefined;
    mountForeign(
      depsOf(fake, {
        theme: {
          themes: ["plain", "contrast", "paper"],
          current: "plain",
          apply: (id: string) => {
            applied.push(id);
            return new Promise<void>((resolve) => {
              release = resolve;
            });
          },
        },
      }),
    );

    fake.fire(THEME_SELECT, "change", { value: "contrast" });
    fake.fire(THEME_SELECT, "change", { value: "paper" });
    release();
    await flush();

    expect(applied).toEqual(["contrast"]);
  });

  it("should take another theme change once the previous write settled", async () => {
    const fake = createFakeHost();
    const applied: string[] = [];
    mountForeign(depsOf(fake, { theme: themeOf(applied) }));

    fake.fire(THEME_SELECT, "change", { value: "contrast" });
    await flush();
    fake.fire(THEME_SELECT, "change", { value: "plain" });
    await flush();

    expect(applied).toEqual(["contrast", "plain"]);
  });

  it("should roll the select back and pin the error when the write fails", async () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        theme: {
          themes: ["plain", "contrast"],
          current: "plain",
          apply: () => Promise.reject(new Error("主题写入失败")),
        },
      }),
    );

    fake.fire(THEME_SELECT, "change", { value: "contrast" });
    await flush();

    expect(attrsOf(fake, THEME_SELECT, "value").at(-1)).toBe("plain");
    expect(lastText(fake, ERROR)).toBe("主题写入失败");
  });

  it("should clear the pinned error when a new theme write starts", async () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        setPermissions: () => Promise.reject(new Error("权限写入失败")),
        theme: themeOf(),
      }),
    );

    fake.fire(PERM_SCRIPTS, "click", {});
    await flush();
    fake.fire(THEME_SELECT, "change", { value: "contrast" });

    expect(lastText(fake, ERROR)).toBe("");
  });

  it("should offer every theme with the current one pre-selected", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake, { theme: themeOf() }));

    const spec = fake.calls
      .filter((call) => call.op === "children" && call.args[0] === THEME_SELECT)
      .map((call) => call.args[1])
      .at(-1);

    expect(spec).toContain('"value":"plain"');
    expect(spec).toContain('"value":"contrast"');
    // The selected flag belongs to the current theme only — a select with two `selected`
    // options would render the wrong initial value.
    expect(spec).not.toContain('"value":"contrast","selected"');
    expect(spec).toContain('"value":"plain","selected"');
  });
});

describe("foreign · listener lifecycle", () => {
  it("should not bind a theme change handler when no theme dep is wired", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake));

    expect(fake.listeners()).not.toContain(`${THEME_SELECT}|change`);
  });

  it("should unbind the theme handler on destroy", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake, { theme: themeOf() }));

    handle.destroy();

    expect(fake.listeners()).not.toContain(`${THEME_SELECT}|change`);
    expect(
      fake.calls.filter((call) => call.op === "off" && call.args[0] === THEME_SELECT),
    ).toHaveLength(1);
  });
});

describe("foreign · annotate handle surface without annotate deps", () => {
  it("should no-op annotationsChanged when the annotate widget was never mounted", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake));

    expect(() => {
      handle.annotationsChanged();
    }).not.toThrow();
    expect(() => {
      handle.focusAnnotation("hr-1");
    }).not.toThrow();
  });
});
