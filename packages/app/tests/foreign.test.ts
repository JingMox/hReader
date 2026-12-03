// This layer tests: the foreign widget (iframe hosting + trust banner + statusbar permission toggles) call-sequence contract —
// sandbox level, banner copy, action button, the two permission toggles, success/failure of write requests — all asserted on `Host` call sequences.

import { describe, expect, it } from "vitest";

import type { Schedule } from "../src/flash.ts";
import {
  mountForeign,
  type DocGate,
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

/** Blacklist of sandbox allow-tokens: if any of them appears in any state, this test should go red. */
const FORBIDDEN = /allow-same-origin|allow-popups|allow-modals|allow-top-navigation|allow-forms/;

/** Common fixture of an effective view: both dimensions off, per-doc mode (toggles clickable). */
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

describe("foreign · mount and banner", () => {
  it("should mount a fully sandboxed iframe, the plain-page banner and the two toggles", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake));

    // Spaces and multibyte chars in docId must be percent-encoded — iframe src is a URL, not a selector.
    expect(attrsOf(fake, FRAME, "src")).toEqual(["/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html"]);
    expect(attrsOf(fake, FRAME, "sandbox")).toEqual([""]);
    expect(attrsOf(fake, FRAME, "hidden")).toEqual(["<removed>"]);
    expect(attrsOf(fake, FRAME, "title")).toEqual([COPY.foreignFrameTitle]);
    expect(attrsOf(fake, FRAME, "allow")).toEqual(["fullscreen"]);
    expect(attrsOf(fake, ROOT, "data-hr-doc")).toEqual(["framed"]);
    expect(attrsOf(fake, BANNER, "hidden")).toEqual(["<removed>"]);

    const banner = lastText(fake, TEXT);
    expect(banner).toContain("这是普通 HTML 页面，脚本和联网默认关闭");
    expect(banner).toContain(COPY.foreignScriptsOff);
    expect(lastText(fake, ACTION)).toBe(COPY.foreignAllow);

    // Two statusbar toggles: paint off/on state and hints per the effective view.
    expect(attrsOf(fake, PERMS, "hidden")).toEqual(["<removed>"]);
    expect(lastText(fake, PERM_SCRIPTS)).toBe("脚本：关");
    expect(lastText(fake, PERM_NETWORK)).toBe("联网：关");
    expect(attrsOf(fake, PERM_SCRIPTS, "data-on")).toEqual(["false"]);
    expect(attrsOf(fake, PERM_SCRIPTS, "aria-pressed")).toEqual(["false"]);
  });

  it("should mount allow-scripts with the disable action when scripts are effective", () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        info: { cls: "foreign", scripts: true, permissions: permsOf({ scripts: true }) },
      }),
    );

    expect(attrsOf(fake, FRAME, "sandbox")).toEqual(["allow-scripts"]);
    expect(lastText(fake, TEXT)).toContain(COPY.foreignScriptsOn);
    expect(lastText(fake, ACTION)).toBe(COPY.foreignDisallow);
    expect(lastText(fake, PERM_SCRIPTS)).toBe("脚本：开");
  });

  it("should mention the granted network dimension in the banner", () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        info: { cls: "foreign", scripts: true, permissions: permsOf({ network: true }) },
      }),
    );

    expect(lastText(fake, TEXT)).toContain(COPY.foreignNetworkOn);
    expect(lastText(fake, PERM_NETWORK)).toBe("联网：开");
    // Network is not governed by the sandbox — the sandbox only governs scripts; network is the server CSP's job.
    expect(attrsOf(fake, FRAME, "sandbox")).toEqual([""]);
  });

  it("should show only the page notice and no action when the page has no scripts", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake, { info: { cls: "foreign", scripts: false } }));

    const banner = lastText(fake, TEXT);
    expect(banner).toBe("这是普通 HTML 页面，脚本和联网默认关闭");
    expect(banner).not.toContain(COPY.foreignScriptsOff);
    expect(attrsOf(fake, ACTION, "hidden")).toEqual([""]);
    expect(lastText(fake, ACTION)).toBeUndefined();
  });

  it("should show the normalize banner/action and keep toggles hidden for normalizable docs", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake, { info: { cls: "normalizable", scripts: false } }));

    expect(lastText(fake, TEXT)).toBe(
      "这份 HTML 可以转换为 hReader 文档，获得目录、旁注和演示（可选）",
    );
    expect(lastText(fake, ACTION)).toBe("转换为 hReader 文档");
    expect(attrsOf(fake, PERMS, "hidden")).toEqual([""]);
  });

  it("should keep toggles hidden when the info carries no permissions view", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake, { info: { cls: "foreign", scripts: true } }));

    expect(attrsOf(fake, PERMS, "hidden")).toEqual([""]);
    expect(attrsOf(fake, FRAME, "sandbox")).toEqual([""]);
  });
});

describe("foreign · banner wording regression", () => {
  it("should never call the page read-only, unsupported or foreign in any permission combination", () => {
    for (const scripts of [false, true]) {
      for (const permScripts of [false, true]) {
        for (const permNetwork of [false, true]) {
          const fake = createFakeHost();
          mountForeign(
            depsOf(fake, {
              info: {
                cls: "foreign",
                scripts,
                permissions: permsOf({ scripts: permScripts, network: permNetwork }),
              },
            }),
          );
          expect(lastText(fake, TEXT) ?? "").not.toMatch(/只读|不支持|外来/);
        }
      }
    }
  });

  it("should keep the normalizable banner free of the retired foreign wording", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake, { info: { cls: "normalizable", scripts: false } }));

    expect(lastText(fake, TEXT) ?? "").not.toContain("外来");
  });
});

describe("foreign · sandbox invariants", () => {
  it("should never combine allow-scripts with the escaping flags across all states", async () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake));

    // Pin the sandbox value for the off → on → off states one by one.
    fake.fire(ACTION, "click", {});
    await flush();
    fake.fire(ACTION, "click", {});
    await flush();

    const sandboxes = attrsOf(fake, FRAME, "sandbox");
    expect(sandboxes).toEqual(["", "allow-scripts", ""]);
    for (const value of sandboxes) expect(value).not.toMatch(FORBIDDEN);
  });
});

describe("foreign · permission toggles", () => {
  it("should POST the scripts patch, re-sandbox and reload the iframe", async () => {
    const fake = createFakeHost();
    const asked: PermissionPatch[] = [];
    mountForeign(
      depsOf(fake, {
        setPermissions: (patch) => {
          asked.push(patch);
          return Promise.resolve(permsOf({ scripts: patch.scripts === true }));
        },
      }),
    );

    fake.fire(PERM_SCRIPTS, "click", {});
    await flush();

    expect(asked).toEqual([{ scripts: true }]);
    expect(attrsOf(fake, FRAME, "sandbox").at(-1)).toBe("allow-scripts");
    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe("/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html?r=n1");
    expect(lastText(fake, TEXT)).toContain(COPY.foreignScriptsOn);
    expect(lastText(fake, ACTION)).toBe(COPY.foreignDisallow);
    expect(attrsOf(fake, PERM_SCRIPTS, "data-on").at(-1)).toBe("true");
  });

  it("should POST the network patch and reload without touching the sandbox", async () => {
    const fake = createFakeHost();
    const asked: PermissionPatch[] = [];
    mountForeign(
      depsOf(fake, {
        setPermissions: (patch) => {
          asked.push(patch);
          return Promise.resolve(permsOf({ network: patch.network === true }));
        },
      }),
    );

    fake.fire(PERM_NETWORK, "click", {});
    await flush();

    expect(asked).toEqual([{ network: true }]);
    // An effective-combo change reloads (CSP changed) without touching the sandbox dimension.
    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe("/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html?r=n1");
    expect(attrsOf(fake, FRAME, "sandbox").at(-1)).toBe("");
    expect(attrsOf(fake, PERM_NETWORK, "data-on").at(-1)).toBe("true");
  });

  it("should apply the server-confirmed effective view rather than the requested one", async () => {
    const fake = createFakeHost();
    // The server clamps the request back to off (e.g. global mode flipped during the write): the UI must follow the confirmed value.
    mountForeign(depsOf(fake, { setPermissions: () => Promise.resolve(permsOf()) }));

    fake.fire(PERM_SCRIPTS, "click", {});
    await flush();

    expect(attrsOf(fake, FRAME, "sandbox").at(-1)).toBe("");
    expect(attrsOf(fake, PERM_SCRIPTS, "data-on").at(-1)).toBe("false");
  });

  it("should surface a failed write in the banner and keep the current state", async () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        setPermissions: () => Promise.reject(new Error("permission write failed")),
      }),
    );

    fake.fire(PERM_SCRIPTS, "click", {});
    await flush();

    expect(lastText(fake, ERROR)).toBe("permission write failed");
    expect(attrsOf(fake, FRAME, "sandbox").at(-1)).toBe("");
    expect(attrsOf(fake, PERM_SCRIPTS, "data-on").at(-1)).toBe("false");
  });

  it("should stringify a non-Error rejection instead of crashing", async () => {
    const fake = createFakeHost();
    const cause: unknown = "boom";
    mountForeign(
      depsOf(fake, {
        setPermissions: () =>
          Promise.resolve().then((): DocPermissions => {
            throw cause;
          }),
      }),
    );

    fake.fire(PERM_SCRIPTS, "click", {});
    await flush();

    expect(lastText(fake, ERROR)).toBe("boom");
  });

  it("should clear the previous error before issuing a new write", async () => {
    const fake = createFakeHost();
    let attempt = 0;
    mountForeign(
      depsOf(fake, {
        setPermissions: (patch) => {
          attempt += 1;
          return attempt === 1
            ? Promise.reject(new Error("first attempt failed"))
            : Promise.resolve(permsOf({ scripts: patch.scripts === true }));
        },
      }),
    );

    fake.fire(PERM_SCRIPTS, "click", {});
    await flush();
    fake.fire(PERM_SCRIPTS, "click", {});
    await flush();

    // The second click clears the error first and repaints on success: the error must not linger into the success state.
    const errors = fake.calls
      .filter((call) => call.op === "text" && call.args[0] === ERROR)
      .map((call) => call.args[1]);
    expect(errors).toEqual(["", "first attempt failed", ""]);
    expect(lastText(fake, TEXT)).toContain(COPY.foreignScriptsOn);
  });

  it("should ignore a second click while a write is in flight", async () => {
    const fake = createFakeHost();
    const asked: PermissionPatch[] = [];
    let release: (value: DocPermissions) => void = () => undefined;
    mountForeign(
      depsOf(fake, {
        setPermissions: (patch) => {
          asked.push(patch);
          return new Promise<DocPermissions>((resolve) => {
            release = resolve;
          });
        },
      }),
    );

    fake.fire(PERM_SCRIPTS, "click", {});
    fake.fire(PERM_SCRIPTS, "click", {});
    fake.fire(PERM_NETWORK, "click", {});
    // The banner action slot serializes the same way: while a write is in flight, action clicks cannot send another.
    fake.fire(ACTION, "click", {});
    expect(asked).toEqual([{ scripts: true }]);

    release(permsOf({ scripts: true }));
    await flush();
    fake.fire(PERM_NETWORK, "click", {});
    await flush();
    expect(asked).toEqual([{ scripts: true }, { network: true }]);
  });

  it("should drive the banner action through the same permissions write", async () => {
    const fake = createFakeHost();
    const asked: PermissionPatch[] = [];
    mountForeign(
      depsOf(fake, {
        setPermissions: (patch) => {
          asked.push(patch);
          return Promise.resolve(permsOf({ scripts: patch.scripts === true }));
        },
      }),
    );

    fake.fire(ACTION, "click", {});
    await flush();

    expect(asked).toEqual([{ scripts: true }]);
    expect(attrsOf(fake, FRAME, "sandbox").at(-1)).toBe("allow-scripts");
  });
});

describe("foreign · global mode takeover", () => {
  const globallyAllowed = permsOf({
    scripts: true,
    scriptsSource: "global",
    modes: { scripts: "allow", network: "per-doc" },
  });

  it("should disable the controlled toggle with the unified-control hint", () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        info: { cls: "foreign", scripts: true, permissions: globallyAllowed },
      }),
    );

    // The toggle shows what is "actually in effect" (on) but is not clickable.
    expect(lastText(fake, PERM_SCRIPTS)).toBe("脚本：开");
    expect(attrsOf(fake, PERM_SCRIPTS, "disabled")).toEqual([""]);
    expect(attrsOf(fake, PERM_SCRIPTS, "title")).toEqual([COPY.permControlled]);
    // The other, non-taken-over dimension stays clickable.
    expect(attrsOf(fake, PERM_NETWORK, "disabled")).toEqual(["<removed>"]);
    expect(attrsOf(fake, PERM_NETWORK, "title")).toEqual(["为本文档开启联网"]);
  });

  it("should ignore clicks on a globally controlled toggle", async () => {
    const fake = createFakeHost();
    const asked: PermissionPatch[] = [];
    mountForeign(
      depsOf(fake, {
        info: { cls: "foreign", scripts: true, permissions: globallyAllowed },
        setPermissions: (patch) => {
          asked.push(patch);
          return Promise.resolve(globallyAllowed);
        },
      }),
    );

    // Greying out is the presentation layer; the logic layer blocks too (a synthetic click bypassing disabled must not emit a write).
    fake.fire(PERM_SCRIPTS, "click", {});
    // The banner action slot is hidden but its listener lives: same logic-layer gate, also must not emit a write.
    fake.fire(ACTION, "click", {});
    await flush();

    expect(asked).toEqual([]);
  });

  it("should hide the banner action while scripts are globally controlled", () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        info: { cls: "foreign", scripts: true, permissions: globallyAllowed },
      }),
    );

    expect(attrsOf(fake, ACTION, "hidden").at(-1)).toBe("");
  });
});

describe("foreign · normalize and refresh", () => {
  it("should call normalize on the action click and surface its failure", async () => {
    const fake = createFakeHost();
    let calls = 0;
    mountForeign(
      depsOf(fake, {
        info: { cls: "normalizable", scripts: false },
        normalize: () => {
          calls += 1;
          return Promise.reject(new Error("normalize failed: locked"));
        },
      }),
    );

    fake.fire(ACTION, "click", {});
    await flush();

    expect(calls).toBe(1);
    expect(lastText(fake, ERROR)).toBe("normalize failed: locked");
  });

  it("should reload the iframe with the event revision or a counter", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake));

    handle.refresh("r9");
    handle.refresh();
    handle.refresh();

    expect(attrsOf(fake, FRAME, "src")).toEqual([
      "/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html",
      "/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html?r=r9",
      "/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html?r=n1",
      "/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html?r=n2",
    ]);
  });
});

describe("foreign · syncInfo reconciliation", () => {
  it("should reload the iframe when the effective network flag changes too", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake));

    handle.syncInfo({
      cls: "foreign",
      scripts: true,
      permissions: permsOf({ network: true }),
    });

    // sandbox unchanged but CSP changed: an effective-combo change reloads.
    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe("/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html?r=n1");
    expect(lastText(fake, TEXT)).toContain(COPY.foreignNetworkOn);
  });

  it("should repaint without reloading when the effective combination is unchanged", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake));

    // The same effective combo reported again (e.g. modes re-stated): do not reload the iframe for nothing.
    handle.syncInfo({ cls: "foreign", scripts: true, permissions: permsOf() });

    expect(attrsOf(fake, FRAME, "src")).toEqual(["/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html"]);
  });

  it("should disable toggles in place when a resync reports global control", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake));

    handle.syncInfo({
      cls: "foreign",
      scripts: true,
      permissions: permsOf({
        scriptsSource: "global",
        modes: { scripts: "deny", network: "per-doc" },
      }),
    });

    expect(attrsOf(fake, PERM_SCRIPTS, "disabled").at(-1)).toBe("");
    expect(attrsOf(fake, PERM_SCRIPTS, "title").at(-1)).toBe(COPY.permControlled);
    // Scripts do not run under global deny, and the toggle text reports off too.
    expect(lastText(fake, PERM_SCRIPTS)).toBe("脚本：关");
  });
});

describe("foreign · frameUrl", () => {
  it("should use info.frameUrl as the iframe src when the server provides one", () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        info: {
          cls: "foreign",
          scripts: true,
          permissions: permsOf(),
          frameUrl: "/f/capA/page/index.html",
        },
      }),
    );

    expect(attrsOf(fake, FRAME, "src")).toEqual(["/f/capA/page/index.html"]);
  });

  it("should fall back to /s/<docId> when info carries no frameUrl", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake));

    expect(attrsOf(fake, FRAME, "src")).toEqual(["/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html"]);
  });

  it("should append the reload tag to frameUrl on refresh", () => {
    const fake = createFakeHost();
    const handle = mountForeign(
      depsOf(fake, {
        info: {
          cls: "foreign",
          scripts: true,
          permissions: permsOf(),
          frameUrl: "/f/capA/page/index.html",
        },
      }),
    );

    handle.refresh("r9");
    handle.refresh();

    expect(attrsOf(fake, FRAME, "src")).toEqual([
      "/f/capA/page/index.html",
      "/f/capA/page/index.html?r=r9",
      "/f/capA/page/index.html?r=n1",
    ]);
  });

  it("should reload onto the new frameUrl when a resync reports a rotated cap", () => {
    const fake = createFakeHost();
    const handle = mountForeign(
      depsOf(fake, {
        info: {
          cls: "foreign",
          scripts: true,
          permissions: permsOf(),
          frameUrl: "/f/capA/page/index.html",
        },
      }),
    );

    // Same effective combo, different cap (e.g. a server restart minted a new
    // one): the frame must move to the fresh URL, not keep the stale 404ing one.
    handle.syncInfo({
      cls: "foreign",
      scripts: true,
      permissions: permsOf(),
      frameUrl: "/f/capB/page/index.html",
    });

    expect(attrsOf(fake, FRAME, "src")).toEqual([
      "/f/capA/page/index.html",
      "/f/capB/page/index.html?r=n1",
    ]);
  });

  it("should not reload when a resync repeats the same frameUrl and combo", () => {
    const fake = createFakeHost();
    const handle = mountForeign(
      depsOf(fake, {
        info: {
          cls: "foreign",
          scripts: true,
          permissions: permsOf(),
          frameUrl: "/f/capA/page/index.html",
        },
      }),
    );

    handle.syncInfo({
      cls: "foreign",
      scripts: true,
      permissions: permsOf(),
      frameUrl: "/f/capA/page/index.html",
    });

    expect(attrsOf(fake, FRAME, "src")).toEqual(["/f/capA/page/index.html"]);
  });

  it("should reset a hostile self-navigation back to frameUrl with network off", () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        info: {
          cls: "foreign",
          scripts: true,
          permissions: permsOf(),
          frameUrl: "/f/capA/doc.html",
        },
      }),
    );
    const docSrc = "/f/capA/doc.html";

    // First load consumes the mount navigation; the second is the document
    // navigating itself away — the reset must point at the same /f/ entry.
    fake.fire(FRAME, "load", {});
    fake.fire(FRAME, "load", {});

    expect(attrsOf(fake, FRAME, "src")).toEqual([docSrc, docSrc]);
    expect(lastText(fake, ERROR)).toBe(COPY.foreignNavBlocked);
  });
});

describe("foreign · theme select deferral", () => {
  it("should lift the theme select's disabled deferral when the change handler is bound", () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        theme: {
          themes: ["atelier-editorial", "deck-noir"],
          current: "atelier-editorial",
          apply: () => Promise.resolve(),
        },
      }),
    );

    expect(attrsOf(fake, `${ROOT} #hr-theme-select`, "disabled")).toEqual(["<removed>"]);
  });

  it("should keep the theme select disabled when no theme dep is wired", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake));

    // No theme dep = no change handler bound: the control stays inert rather
    // than offering a dead dropdown.
    expect(attrsOf(fake, `${ROOT} #hr-theme-select`, "disabled")).toEqual([]);
  });
});

describe("foreign · destroy", () => {
  it("should unbind the action/toggles, blank the frame and hand the chrome back", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake));

    handle.destroy();

    expect(fake.listeners()).toEqual([]);
    expect(attrsOf(fake, ROOT, "data-hr-doc").at(-1)).toBe("<removed>");
    expect(attrsOf(fake, BANNER, "hidden").at(-1)).toBe("");
    expect(attrsOf(fake, PERMS, "hidden").at(-1)).toBe("");
    expect(attrsOf(fake, FRAME, "hidden").at(-1)).toBe("");
    // Scripts under allow-scripts only stop when the source changes: pulling src is more thorough than detaching the iframe.
    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe("about:blank");
  });

  it("should swallow a permissions write that lands after destroy", async () => {
    const fake = createFakeHost();
    let release: (value: DocPermissions) => void = () => undefined;
    const handle = mountForeign(
      depsOf(fake, {
        setPermissions: () =>
          new Promise<DocPermissions>((resolve) => {
            release = resolve;
          }),
      }),
    );

    fake.fire(PERM_SCRIPTS, "click", {});
    handle.destroy();

    // User toggles then immediately switches away: by the time the promise lands the shell is returned — the toggle and banner must not resurrect, src must not be written back.
    release(permsOf({ scripts: true }));
    await flush();

    expect(attrsOf(fake, BANNER, "hidden").at(-1)).toBe("");
    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe("about:blank");
    expect(attrsOf(fake, FRAME, "sandbox").at(-1)).toBe("");
    expect(attrsOf(fake, PERM_SCRIPTS, "data-on").at(-1)).toBe("false");
  });

  it("should swallow a normalize failure that lands after destroy", async () => {
    const fake = createFakeHost();
    let reject: (cause: unknown) => void = () => undefined;
    const handle = mountForeign(
      depsOf(fake, {
        info: { cls: "normalizable", scripts: false },
        normalize: () =>
          new Promise<void>((_resolve, rej) => {
            reject = rej;
          }),
      }),
    );

    fake.fire(ACTION, "click", {});
    handle.destroy();

    reject(new Error("late failure"));
    await flush();

    // A late error must not resurrect the banner either — otherwise a managed document's shell carries a foreign banner.
    expect(attrsOf(fake, BANNER, "hidden").at(-1)).toBe("");
    expect(lastText(fake, ERROR)).toBe("");
  });

  it("should swallow a permissions rejection that lands after destroy", async () => {
    const fake = createFakeHost();
    let reject: (cause: unknown) => void = () => undefined;
    const handle = mountForeign(
      depsOf(fake, {
        setPermissions: () =>
          new Promise<DocPermissions>((_resolve, rej) => {
            reject = rej;
          }),
      }),
    );

    fake.fire(PERM_SCRIPTS, "click", {});
    handle.destroy();

    reject(new Error("late rejection"));
    await flush();

    expect(attrsOf(fake, BANNER, "hidden").at(-1)).toBe("");
    expect(lastText(fake, ERROR)).toBe("");
  });

  it("should ignore a refresh that arrives after destroy", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake));

    handle.destroy();
    handle.refresh("late");

    // An event arriving after destroy (a doc.changed squeezed in before close) must not write back src.
    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe("about:blank");
  });

  it("should ignore a resync that lands after destroy", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake));

    handle.destroy();
    handle.syncInfo({
      cls: "foreign",
      scripts: true,
      permissions: permsOf({ scripts: true }),
    });

    // An info re-fetch landing after destroy (a slow server reply in a sync race) must not resurrect the banner or change the sandbox level.
    expect(attrsOf(fake, BANNER, "hidden").at(-1)).toBe("");
    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe("about:blank");
  });

  it("should swallow a theme write that lands after destroy", async () => {
    const fake = createFakeHost();
    let release: () => void = () => undefined;
    const handle = mountForeign(
      depsOf(fake, {
        theme: {
          themes: ["atelier-editorial", "deck-noir"],
          current: "atelier-editorial",
          apply: () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        },
      }),
    );

    fake.fire(`${ROOT} #hr-theme-select`, "change", { value: "deck-noir" });
    handle.destroy();

    release();
    await flush();

    // Switch away mid theme-write: once it lands, it must not reload the iframe again.
    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe("about:blank");
  });

  it("should swallow a theme rejection that lands after destroy", async () => {
    const fake = createFakeHost();
    let reject: (cause: unknown) => void = () => undefined;
    const handle = mountForeign(
      depsOf(fake, {
        theme: {
          themes: ["atelier-editorial", "deck-noir"],
          current: "atelier-editorial",
          apply: () =>
            new Promise((_resolve, rej) => {
              reject = rej;
            }),
        },
      }),
    );

    fake.fire(`${ROOT} #hr-theme-select`, "change", { value: "deck-noir" });
    handle.destroy();

    reject(new Error("late write failure"));
    await flush();

    // A late failure must not roll back the select nor push the error into the managed shell's error slot.
    expect(lastText(fake, ERROR)).toBe("");
  });
});

describe("foreign · self-navigation interception", () => {
  it("should reset the frame to /s/ and flag the banner on an unmarked load with network off", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake));
    const docSrc = "/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html";

    // The first load cancels the mount-time navigation; a later load is the document navigating itself (meta refresh / target=_self / location=).
    fake.fire(FRAME, "load", {});
    fake.fire(FRAME, "load", {});

    expect(attrsOf(fake, FRAME, "src")).toEqual([docSrc, docSrc]);
    expect(lastText(fake, ERROR)).toBe(COPY.foreignNavBlocked);
    expect(attrsOf(fake, BANNER, "hidden").at(-1)).toBe("<removed>");
  });

  it("should reset on every hostile load, not only the first", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake));
    const docSrc = "/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html";

    fake.fire(FRAME, "load", {});
    fake.fire(FRAME, "load", {});
    fake.fire(FRAME, "load", {});
    fake.fire(FRAME, "load", {});

    // The src written for the reset is also a self-write navigation: second load blocks once, third cancels the reset, fourth blocks again.
    expect(attrsOf(fake, FRAME, "src")).toEqual([docSrc, docSrc, docSrc]);
  });

  it("should let an unmarked load pass when the network dimension is on", () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        info: { cls: "foreign", scripts: true, permissions: permsOf({ network: true }) },
      }),
    );

    fake.fire(FRAME, "load", {});
    fake.fire(FRAME, "load", {});

    // Network is all-in: in-frame navigation is part of the granted semantics — no src rewrite, no error.
    expect(attrsOf(fake, FRAME, "src")).toEqual(["/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html"]);
    expect(lastText(fake, ERROR)).toBeUndefined();
  });

  it("should consume our own refresh without flagging it", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake));
    const docSrc = "/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html";

    fake.fire(FRAME, "load", {});
    handle.refresh("rev9");
    fake.fire(FRAME, "load", {});

    // refresh's load is self-initiated: after canceling, no reset and no notice.
    expect(attrsOf(fake, FRAME, "src")).toEqual([docSrc, `${docSrc}?r=rev9`]);
    expect(lastText(fake, ERROR)).toBeUndefined();
  });

  it("should ignore a load that lands after destroy", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake));

    handle.destroy();
    fake.fire(FRAME, "load", {});

    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe("about:blank");
    expect(lastText(fake, ERROR)).toBeUndefined();
  });
});

describe("foreign · frame-src veto notice", () => {
  const docSrc = "/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html";
  const VIOLATION = "securitypolicyviolation";
  const ANN_BTN = `${ROOT} #hr-annotate-btn`;

  /** Minimal annotate deps (the same shape foreign-annotate.test.ts drives): enough for enter/exit, no panel. */
  const annotateStub = (): NonNullable<ForeignDeps["annotate"]> => ({
    io: {
      mint: () => Promise.resolve("/f/cap/frame?at=t1"),
      list: () => Promise.resolve([]),
      add: () => Promise.resolve(),
    },
    env: {
      onMessage: () => () => undefined,
      frameWindow: () => ({}),
      postToFrame: () => undefined,
      frameRect: () => undefined,
      viewport: () => ({ width: 1024, height: 768 }),
    },
  });

  it("should flag the blocked notice and re-mount the doc when a frame-src veto arrives with network on", () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        info: { cls: "foreign", scripts: true, permissions: permsOf({ network: true }) },
      }),
    );

    // The mount load cancels the mount credit; Chrome then reports the veto on the document.
    fake.fire(FRAME, "load", {});
    const unhidesBefore = attrsOf(fake, BANNER, "hidden").length;
    fake.fireDocument(VIOLATION, { effectiveDirective: "frame-src" });

    expect(lastText(fake, ERROR)).toBe(COPY.foreignNavBlocked);
    // The veto must write a new unhide on the "hidden" attribute itself — a call under a different
    // name would leave these counts unchanged (the write exists only if it is counted here).
    expect(attrsOf(fake, BANNER, "hidden")).toHaveLength(unhidesBefore + 1);
    expect(attrsOf(fake, BANNER, "hidden").at(-1)).toBe("<removed>");
    // With network granted the load gate ignores the vetoed landing, so the veto path re-mounts the doc itself.
    expect(attrsOf(fake, FRAME, "src")).toEqual([docSrc, docSrc]);
  });

  it("should flag the notice but leave the re-mount to the error-page load when network is off", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake));

    fake.fire(FRAME, "load", {});
    fake.fireDocument(VIOLATION, { effectiveDirective: "frame-src" });

    expect(lastText(fake, ERROR)).toBe(COPY.foreignNavBlocked);
    // The veto itself must not re-mount: under network-off the error page's own load event is the reset trigger (one src write per cycle, not two).
    expect(attrsOf(fake, FRAME, "src")).toEqual([docSrc]);

    fake.fire(FRAME, "load", {});
    expect(attrsOf(fake, FRAME, "src")).toEqual([docSrc, docSrc]);
  });

  it("should ignore security-policy violations of other directives", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake));

    fake.fireDocument(VIOLATION, { effectiveDirective: "img-src" });

    expect(lastText(fake, ERROR)).toBeUndefined();
    expect(attrsOf(fake, FRAME, "src")).toEqual([docSrc]);
  });

  it("should flag the notice without a reset when the doc has no permissions view", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake, { info: { cls: "foreign", scripts: true } }));

    fake.fireDocument(VIOLATION, { effectiveDirective: "frame-src" });

    expect(lastText(fake, ERROR)).toBe(COPY.foreignNavBlocked);
    expect(attrsOf(fake, FRAME, "src")).toEqual([docSrc]);
  });

  it("should still reset on a veto while annotate is mounted but inactive", () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        annotate: annotateStub(),
        info: {
          cls: "foreign",
          scripts: true,
          permissions: permsOf({ network: true }),
          frameUrl: "/f/cap/doc.html",
        },
      }),
    );

    fake.fire(FRAME, "load", {});
    fake.fireDocument(VIOLATION, { effectiveDirective: "frame-src" });

    expect(lastText(fake, ERROR)).toBe(COPY.foreignNavBlocked);
    expect(attrsOf(fake, FRAME, "src")).toEqual(["/f/cap/doc.html", "/f/cap/doc.html"]);
  });

  it("should leave the notice slot and the frame to annotate while annotate mode is active", async () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        annotate: annotateStub(),
        info: {
          cls: "foreign",
          scripts: true,
          permissions: permsOf({ network: true }),
          frameUrl: "/f/cap/doc.html",
        },
      }),
    );
    fake.fire(ANN_BTN, "click", {});
    await flush();

    fake.fireDocument(VIOLATION, { effectiveDirective: "frame-src" });

    // Annotate mode owns the error slot and the minted frame URL: entry already cleared the slot, and the veto path must not clobber either.
    expect(lastText(fake, ERROR)).toBe("");
    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe("/f/cap/frame?at=t1");
  });

  it("should keep the held loop-exit notice when a frame-src veto lands after the pull-back exit", async () => {
    const fake = createFakeHost();
    mountForeign(
      depsOf(fake, {
        annotate: annotateStub(),
        info: {
          cls: "foreign",
          scripts: true,
          permissions: permsOf(),
          frameUrl: "/f/cap/doc.html",
        },
      }),
    );
    fake.fire(ANN_BTN, "click", {});
    await flush();

    // Two credited loads (mount + mint navigation), then three page-initiated loads are pull-backs;
    // the third exits annotate mode and holds the loop notice in the error slot.
    for (let i = 0; i < 5; i += 1) fake.fire(FRAME, "load", {});
    await flush();
    expect(lastText(fake, ERROR)).toBe(COPY.annotateLoopExit);

    fake.fireDocument(VIOLATION, { effectiveDirective: "frame-src" });

    // The looping page keeps vetoing itself after the exit: the held notice must not be replaced.
    expect(lastText(fake, ERROR)).toBe(COPY.annotateLoopExit);
  });

  it("should mount and tear down cleanly when the host cannot report document events", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake, { host: { ...fake.host, onDocument: undefined } }));

    handle.destroy();

    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe("about:blank");
  });

  it("should unbind the document listener on destroy", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake));

    handle.destroy();

    expect(fake.listeners()).toEqual([]);
    fake.fireDocument(VIOLATION, { effectiveDirective: "frame-src" });
    expect(lastText(fake, ERROR)).toBeUndefined();
  });
});

describe("foreign · frame-src veto re-mount window", () => {
  const docSrc = "/s/%E5%A4%96%20%E6%96%87%E6%A1%A3.html";
  const VIOLATION = "securitypolicyviolation";

  interface ManualClock {
    readonly schedule: Schedule;
    /** Move the clock forward, firing every timer due at or before the new time, in due order. */
    readonly advance: (ms: number) => void;
    /** Expiry callbacks that actually ran (a cancelled timer never does — the destroy pin reads this). */
    readonly ran: () => number;
  }

  const clockOf = (): ManualClock => {
    const timers: { at: number; run: () => void; dead: boolean }[] = [];
    let now = 0;
    let ran = 0;
    return {
      schedule: (ms, run) => {
        const timer = { at: now + ms, run, dead: false };
        timers.push(timer);
        return () => {
          timer.dead = true;
        };
      },
      advance: (ms) => {
        now += ms;
        for (;;) {
          const due = timers
            .filter((timer) => !timer.dead && timer.at <= now)
            .sort((a, b) => a.at - b.at)[0];
          if (due === undefined) return;
          due.dead = true;
          ran += 1;
          due.run();
        }
      },
      ran: () => ran,
    };
  };

  /** Network-on rig: every veto wants a re-mount; the mount load cancels the mount credit first. */
  const rigOf = (): {
    fake: FakeHost;
    clock: ManualClock;
    handle: ReturnType<typeof mountForeign>;
  } => {
    const fake = createFakeHost();
    const clock = clockOf();
    const handle = mountForeign(
      depsOf(fake, {
        schedule: clock.schedule,
        info: { cls: "foreign", scripts: true, permissions: permsOf({ network: true }) },
      }),
    );
    fake.fire(FRAME, "load", {}); // the mount navigation commits (credit spent)
    return { fake, clock, handle };
  };

  const veto = (fake: FakeHost): void => {
    fake.fireDocument(VIOLATION, { effectiveDirective: "frame-src" });
  };

  const srcWrites = (fake: FakeHost): number => attrsOf(fake, FRAME, "src").length;

  it("should re-mount on the first two vetoes inside the window but hold the third", () => {
    const { fake } = rigOf();

    veto(fake); // veto 1 → re-mount
    veto(fake); // veto 2 → re-mount
    expect(srcWrites(fake)).toBe(3); // mount + 2 re-mounts
    veto(fake); // veto 3 inside the window → held: no re-mount
    expect(srcWrites(fake)).toBe(3);
    veto(fake); // the hold keeps holding while vetoes continue inside the window
    expect(srcWrites(fake)).toBe(3);
    // The blocked notice is still written on every veto — only the re-mount is bounded.
    expect(lastText(fake, ERROR)).toBe(COPY.foreignNavBlocked);
    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe(docSrc);
  });

  it("should re-mount when the third veto lands exactly 10 000 ms after the first", () => {
    const { fake, clock } = rigOf();

    veto(fake); // veto 1 at t=0
    clock.advance(5_000);
    veto(fake); // veto 2 at t=5 000
    clock.advance(5_000); // t=10 000: veto 1's window expired a tick ago
    veto(fake); // veto 3 at t=10 000 → 2 live vetoes → still re-mounts
    expect(srcWrites(fake)).toBe(4);
  });

  it("should hold the third veto that lands 9 999 ms after the first", () => {
    const { fake, clock } = rigOf();

    veto(fake); // veto 1 at t=0
    clock.advance(5_000);
    veto(fake); // veto 2 at t=5 000
    clock.advance(4_999); // t=9 999: veto 1 still inside the window
    veto(fake); // veto 3 at t=9 999 → 3 live vetoes → held
    expect(srcWrites(fake)).toBe(3);
    expect(lastText(fake, ERROR)).toBe(COPY.foreignNavBlocked);
  });

  it("should reset the re-mount counter on a reader-driven frame reload", () => {
    const { fake, handle } = rigOf();

    veto(fake);
    veto(fake);
    veto(fake); // held: src writes stop at 3
    expect(srcWrites(fake)).toBe(3);

    handle.refresh(); // a fresh document load resets the window
    expect(srcWrites(fake)).toBe(4); // the refresh's own tagged navigation
    fake.fire(FRAME, "load", {}); // the refresh commits (credit spent)

    veto(fake); // the count starts at zero: two re-mounts fit the window again
    veto(fake);
    expect(srcWrites(fake)).toBe(6);
    expect(attrsOf(fake, FRAME, "src").at(-1)).toBe(docSrc);
    veto(fake); // and the third inside the new window holds again
    expect(srcWrites(fake)).toBe(6);
  });

  it("should cancel pending veto expiries on destroy", () => {
    const { fake, clock, handle } = rigOf();

    veto(fake);
    veto(fake); // two expiry timers armed
    handle.destroy();
    clock.advance(60_000);

    // A leaked expiry would fire on the advance; cancellation means zero runs.
    expect(clock.ran()).toBe(0);
  });
});

describe("foreign · shell gate reporting", () => {
  it("should report the foreign gate with the effective network state on mount", () => {
    const fake = createFakeHost();
    const gates: DocGate[] = [];
    mountForeign(depsOf(fake, { reportGate: (gate) => gates.push(gate) }));

    expect(gates).toEqual([{ docId: "外 文档.html", foreign: true, network: false }]);
  });

  it("should re-report the gate whenever syncInfo refreshes the effective view", () => {
    const fake = createFakeHost();
    const gates: DocGate[] = [];
    const handle = mountForeign(depsOf(fake, { reportGate: (gate) => gates.push(gate) }));

    handle.syncInfo({ cls: "foreign", scripts: true, permissions: permsOf({ network: true }) });

    expect(gates.at(-1)).toEqual({ docId: "外 文档.html", foreign: true, network: true });
  });

  it("should clear the gate on destroy so a following managed doc keeps open-external", () => {
    const fake = createFakeHost();
    const gates: DocGate[] = [];
    const handle = mountForeign(depsOf(fake, { reportGate: (gate) => gates.push(gate) }));

    handle.destroy();

    expect(gates.at(-1)).toEqual({ docId: "外 文档.html", foreign: false, network: false });
  });

  it("should stay silent when the embedding shell never provided a gate channel", () => {
    const fake = createFakeHost();
    const handle = mountForeign(depsOf(fake));

    // No reportGate dep: this code path must not blow up in a browser.
    handle.syncInfo({ cls: "foreign", scripts: true, permissions: permsOf({ network: true }) });
    handle.destroy();
  });
});
