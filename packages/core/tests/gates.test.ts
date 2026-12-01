import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

// Gate effectiveness tests: run lintText over in-memory virtual content + the real config, and
// assert violations are definitely caught with the exact ruleId.
// filePath must be a real file belonging to some tsconfig project (projectService refuses
// free-floating paths); here we reuse this file itself: the content still only comes from memory
// and this file on disk stays lint-clean.
const REPO_ROOT = decodeURIComponent(new URL("../../../", import.meta.url).pathname);
const PROBE_FILE = `${REPO_ROOT}packages/core/tests/gates.test.ts`;
// An app/src path: file scope decides which file-scoped rules (app's Node-globals ban)
// apply to the in-memory source.
const APP_SRC_PROBE_FILE = `${REPO_ROOT}packages/app/src/state.ts`;

interface Probe {
  readonly name: string;
  readonly ruleId: string;
  readonly source: string;
}

const PROBES: readonly Probe[] = [
  {
    name: "any comment",
    ruleId: "@typescript-eslint/no-explicit-any",
    source:
      "export function bad(value: unknown): number {\n  const loose: any = value;\n  return loose;\n}",
  },
  {
    name: "object literal assertion",
    ruleId: "@typescript-eslint/consistent-type-assertions",
    source: "export const casted = { a: 1 } as { a: number; b: number };\nconsole.log(casted);",
  },
  {
    name: "ts-ignore comment",
    ruleId: "@typescript-eslint/ban-ts-comment",
    source: `// @ts-ignore\nexport const implicit: number = "not a number";`,
  },
  {
    name: "eslint-disable without description",
    ruleId: "@eslint-community/eslint-comments/require-description",
    source: `// eslint-disable-next-line no-console\nexport const suppressed = 1;`,
  },
  {
    name: "deep import",
    ruleId: "no-restricted-imports",
    source: 'import { HrError } from "@hreader/core/src/index";\nexport const probe = HrError;',
  },
  {
    name: "default export",
    ruleId: "import/no-default-export",
    source: "export default 1;",
  },
];

const eslint = new ESLint({ cwd: REPO_ROOT });

async function ruleIdsFor(source: string, filePath: string = PROBE_FILE): Promise<string[]> {
  const results = await eslint.lintText(source, { filePath });
  return results.flatMap((result) => result.messages).map((message) => message.ruleId ?? "");
}

describe("lint gate effectiveness", () => {
  it("should stay silent on a clean file (probe is not red for the wrong reason)", async () => {
    expect(await ruleIdsFor("export {};")).toEqual([]);
  }, 120_000);

  it("should not treat a deep-import rejection as covering the package-root boundary", async () => {
    // Blind-spot forensics: root imports from @hreader/core into other @hreader/* packages are
    // not restricted by ESLint; the package boundary is guarded by dependency-cruiser's
    // core-is-a-foundation rule.
    const ruleIds = await ruleIdsFor('import "@hreader/renderer-html";');
    expect(ruleIds).not.toContain("no-restricted-imports");
  }, 120_000);

  it("should report no-restricted-globals for Node globals inside packages/app/src", async () => {
    // packages/app/src is served to the browser verbatim: `process`/`Buffer` must not
    // compile in. The rule is file-scoped, so the probe has to lint at an app/src path.
    const ruleIds = await ruleIdsFor("export const probe = process.env.HOME;", APP_SRC_PROBE_FILE);
    expect(ruleIds).toContain("no-restricted-globals");
  }, 120_000);

  it("should report no-restricted-properties for globalThis.<node global> inside packages/app/src", async () => {
    // `globalThis.process` dodges no-restricted-globals: member access sees no bare
    // `process` identifier. The property-level ban must catch every banned global
    // reached through globalThis — and leave browser-side properties (console) alone.
    for (const source of [
      "export const probe1 = globalThis.process.env.HOME;",
      "export const probe2 = globalThis.Buffer.from([]);",
      'export const probe3 = globalThis.require("fs");',
    ]) {
      expect(await ruleIdsFor(source, APP_SRC_PROBE_FILE)).toContain("no-restricted-properties");
    }
    const clean = await ruleIdsFor(
      "export const probe = globalThis.console?.error;",
      APP_SRC_PROBE_FILE,
    );
    expect(clean).not.toContain("no-restricted-properties");
  }, 120_000);
});

for (const probe of PROBES) {
  describe(`lint gate: ${probe.name}`, () => {
    it(`should report ${probe.ruleId}`, async () => {
      expect(await ruleIdsFor(probe.source)).toContain(probe.ruleId);
    }, 120_000);
  });
}
