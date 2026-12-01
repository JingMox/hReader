// Adversarial surface: the foreign iframe's sandbox must be in place before src.
// The static index.html's <iframe id="hr-foreign-frame"> carries no sandbox — if the first src navigation
// commits before sandbox is set, the foreign document loads one round as an **unsandboxed** same-origin page
// (reads cookies, same-origin fetches). src-then-sandbox in the same task is usually still sandboxed on
// mainstream browsers (the flags are sampled at navigation commit), but that is a spec gray area; on bfcache-restore/element-reuse paths the order is life or death. Pin the order — do not bet on timing.

import { describe, expect, it } from "vitest";

import { mountForeign, type ForeignDeps } from "../src/widgets/foreign.ts";
import { createFakeHost } from "./support/fake-host.ts";

const ROOT = "#hr-root";
const FRAME = `${ROOT} #hr-foreign-frame`;

const depsOf = (host: ReturnType<typeof createFakeHost>["host"]): ForeignDeps => ({
  host,
  parent: ROOT,
  docId: "doc.html",
  info: { cls: "foreign", scripts: true },
  setPermissions: (patch) =>
    Promise.resolve({
      scripts: patch.scripts === true,
      network: patch.network === true,
      scriptsSource: "doc",
      networkSource: "doc",
      modes: { scripts: "per-doc", network: "per-doc" },
    }),
  normalize: () => Promise.resolve(),
  theme: undefined,
});

describe("foreign · sandbox/src ordering", () => {
  it("should set the sandbox attribute before the first src navigation", () => {
    const fake = createFakeHost();
    mountForeign(depsOf(fake.host));

    const calls = fake.calls.filter((call) => call.op === "attr" && call.args[0] === FRAME);
    const sandboxAt = calls.findIndex((call) => call.args[1] === "sandbox");
    const srcAt = calls.findIndex((call) => call.args[1] === "src");

    expect(srcAt).toBeGreaterThanOrEqual(0);
    expect(sandboxAt).toBeGreaterThanOrEqual(0);
    expect(sandboxAt).toBeLessThan(srcAt);
  });

  it("should keep the sandbox-before-src order when info carries a frameUrl", () => {
    const fake = createFakeHost();
    const deps = depsOf(fake.host);
    mountForeign({
      ...deps,
      info: { cls: "foreign", scripts: true, frameUrl: "/f/capA/doc.html" },
    });

    const calls = fake.calls.filter((call) => call.op === "attr" && call.args[0] === FRAME);
    const sandboxAt = calls.findIndex((call) => call.args[1] === "sandbox");
    const srcAt = calls.findIndex((call) => call.args[1] === "src");

    expect(srcAt).toBeGreaterThanOrEqual(0);
    expect(sandboxAt).toBeGreaterThanOrEqual(0);
    expect(sandboxAt).toBeLessThan(srcAt);
  });
});
