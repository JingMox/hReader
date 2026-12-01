// Repo-wide static checks (type-aware rules + module boundaries); formatting belongs to Prettier.
import js from "@eslint/js";
import eslintComments from "@eslint-community/eslint-plugin-eslint-comments";
import vitestPlugin from "@vitest/eslint-plugin";
import importPlugin from "eslint-plugin-import";
import globals from "globals";
import tseslint from "typescript-eslint";

// The root config file (vitest.config.ts) is in tsconfig.json's include, same project as the sources.
const TS_FILE_PATTERNS = ["**/*.{ts,tsx,mts,cts}"];

const sharedRules = {
  "no-console": "error",
};

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/coverage/**",
      ".stryker-tmp/**",
      "release-artifacts/**",
      "packages/desktop/src-tauri/target/**",
      "packages/desktop/src-tauri/resources/**",
      "packages/cli/styles/**",
      "packages/mcp-server/styles/**",
      "skills/hreader/scripts/cli.mjs",
      "skills/hreader/scripts/styles/**",
      "pnpm-lock.yaml",
    ],
  },
  {
    // Exemption-comment rules follow mainstream projects: eslint-disable is allowed but must be
    // bounded (no bare global disable), owned (no unexplained exemption), and never duplicated or
    // aggregated.
    plugins: { "@eslint-community/eslint-comments": eslintComments },
    rules: {
      "@eslint-community/eslint-comments/disable-enable-pair": ["error", { allowWholeFile: true }],
      "@eslint-community/eslint-comments/no-aggregating-enable": "error",
      "@eslint-community/eslint-comments/no-duplicate-disable": "error",
      "@eslint-community/eslint-comments/no-unlimited-disable": "error",
      "@eslint-community/eslint-comments/no-unused-enable": "error",
      "@eslint-community/eslint-comments/require-description": "error",
    },
  },
  {
    files: TS_FILE_PATTERNS,
    extends: [
      js.configs.recommended,
      ...tseslint.configs.strictTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
    ],
    plugins: { import: importPlugin },
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      ...sharedRules,
      // TS itself checks undefined and unused variables; the core rule false-positives on
      // type-only imports.
      "no-undef": "off",
      "no-unused-vars": "off",

      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      // typescript-eslint's semantic default shape: `as` assertions allowed, object-literal
      // assertions banned (a literal is already the most specific type — an assertion can only be
      // wrong, never righter).
      "@typescript-eslint/consistent-type-assertions": [
        "error",
        { assertionStyle: "as", objectLiteralTypeAssertions: "never" },
      ],
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "separate-type-imports" },
      ],
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-expect-error": "allow-with-description",
          "ts-ignore": true,
          "ts-nocheck": true,
        },
      ],

      "import/no-default-export": "error",
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@hreader/*/src/*", "@hreader/*/dist/*"],
              message:
                "cross-package imports must go through the public entry of @hreader/<name>; deep imports are forbidden.",
            },
          ],
        },
      ],
    },
  },
  {
    // The pure layer (state/keys/theme switching/SSE/storage/guards) must not touch browser
    // globals. depcruise governs "module dependencies"; this one governs "name resolution" —
    // together they put the layering rule into config.
    files: ["packages/app/src/{keys,state,style-switch,sse,store,guard}.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "document",
          message:
            "the pure layer must not touch the DOM: globals are only allowed in main.ts / dom.ts.",
        },
        {
          name: "window",
          message:
            "the pure layer must not touch the DOM: globals are only allowed in main.ts / dom.ts.",
        },
        {
          name: "fetch",
          message:
            "the pure layer must not make requests: IO comes from boot/main through injected deps.",
        },
        {
          name: "EventSource",
          message:
            "the pure layer must not open connections: SSE goes through the injected SourceLike.",
        },
        {
          name: "localStorage",
          message: "the pure layer must not persist: state lives in state.ts; no browser storage.",
        },
      ],
      // `globalThis.document` dodges no-restricted-globals the same way globalThis.process
      // does below: member access carries no bare restricted identifier.
      "no-restricted-properties": [
        "error",
        ...["document", "window", "fetch", "EventSource", "localStorage"].map((property) => ({
          object: "globalThis",
          property,
          message: "the pure layer must not touch the DOM, even via globalThis.",
        })),
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "../dom.ts",
              importNames: ["createDomHost"],
              message:
                "the pure layer only knows the Host type; it must not reach into DOM adapters.",
            },
            {
              name: "./dom.ts",
              importNames: ["createDomHost"],
              message:
                "the pure layer only knows the Host type; it must not reach into DOM adapters.",
            },
          ],
          patterns: [
            {
              group: ["@hreader/*/src/*", "@hreader/*/dist/*"],
              message:
                "cross-package imports must go through the public entry of @hreader/<name>; deep imports are forbidden.",
            },
          ],
        },
      ],
    },
  },
  {
    // packages/app/src is served to the browser verbatim: Node-only globals must never
    // compile in. tsc's "types": ["node"] makes them visible to the whole program (types
    // cannot be scoped per file), so this rule restores the boundary. Import edges are
    // gated separately by depcruise's app-src-stays-browser-pure rule.
    files: ["packages/app/src/**/*.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "process",
          message:
            "packages/app/src ships to the browser; Node globals are forbidden (src/version.ts is the only audited Node-side module).",
        },
        {
          name: "Buffer",
          message:
            "packages/app/src ships to the browser; Node globals are forbidden (src/version.ts is the only audited Node-side module).",
        },
        {
          name: "__dirname",
          message:
            "packages/app/src ships to the browser; Node globals are forbidden (src/version.ts is the only audited Node-side module).",
        },
        {
          name: "__filename",
          message:
            "packages/app/src ships to the browser; Node globals are forbidden (src/version.ts is the only audited Node-side module).",
        },
        {
          name: "global",
          message:
            "packages/app/src ships to the browser; Node globals are forbidden (src/version.ts is the only audited Node-side module).",
        },
        {
          name: "require",
          message:
            "packages/app/src ships to the browser; Node globals are forbidden (src/version.ts is the only audited Node-side module).",
        },
        {
          name: "module",
          message:
            "packages/app/src ships to the browser; Node globals are forbidden (src/version.ts is the only audited Node-side module).",
        },
        {
          name: "exports",
          message:
            "packages/app/src ships to the browser; Node globals are forbidden (src/version.ts is the only audited Node-side module).",
        },
        {
          name: "setImmediate",
          message:
            "packages/app/src ships to the browser; Node globals are forbidden (src/version.ts is the only audited Node-side module).",
        },
        {
          name: "clearImmediate",
          message:
            "packages/app/src ships to the browser; Node globals are forbidden (src/version.ts is the only audited Node-side module).",
        },
      ],
      // `globalThis.process` is a member access, not a bare identifier — it slips past
      // no-restricted-globals. Ban the same Node globals as globalThis properties
      // (globalThis.console stays legal; log.ts uses it as the browser console).
      "no-restricted-properties": [
        "error",
        ...[
          "process",
          "Buffer",
          "__dirname",
          "__filename",
          "global",
          "require",
          "module",
          "exports",
          "setImmediate",
          "clearImmediate",
        ].map((property) => ({
          object: "globalThis",
          property,
          message:
            "packages/app/src ships to the browser; Node globals are forbidden even via globalThis (src/version.ts is the only audited Node-side module).",
        })),
      ],
    },
  },
  {
    // A widget may `import type { Host }` but must not take the adapter implementation; eslint
    // only sees names, so narrow by importNames.
    files: ["packages/app/src/widgets/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "../dom.ts",
              importNames: ["createDomHost"],
              message:
                "widgets only depend on the Host interface; they must not reach into adapter implementations.",
            },
            {
              name: "./dom.ts",
              importNames: ["createDomHost"],
              message:
                "widgets only depend on the Host interface; they must not reach into adapter implementations.",
            },
          ],
          patterns: [
            {
              group: ["@hreader/*/src/*", "@hreader/*/dist/*"],
              message:
                "cross-package imports must go through the public entry of @hreader/<name>; deep imports are forbidden.",
            },
          ],
        },
      ],
    },
  },
  {
    // Test-title convention (CONTRIBUTING): `it`/`test` titles read
    // `should <behavior> [when <condition>]`; `describe` titles stay free-form.
    // The file list mirrors what the vitest configs include: package test dirs,
    // the repo-level tests/ suites (leak-guard, adversarial, integration, chrome,
    // perf), plus `*.spec.ts` (leak-guard's temp-sweep fixtures).
    files: ["packages/*/tests/**/*.test.ts", "tests/**/*.test.ts", "**/*.spec.ts"],
    plugins: { vitest: vitestPlugin },
    rules: {
      "vitest/valid-title": [
        "error",
        {
          mustMatch: { it: "^should ", test: "^should " },
          // `it(label, …)` over a table of `should …` strings cannot be verified
          // statically (desktop/tests/bridge-token.test.ts), so identifier titles
          // stay legal; every other non-string title still errors.
          allowArguments: true,
        },
      ],
    },
  },
  {
    // Build/test configs must default-export; the whitelist covers only these files.
    files: ["**/*.config.ts"],
    rules: { "import/no-default-export": "off" },
  },
  {
    // Pi only loads single-file extensions; `export default (pi) => void` is the only entry for that shape.
    files: ["packages/pi-extension/pi-hreader.ts"],
    rules: { "import/no-default-export": "off" },
  },
  {
    files: ["packages/desktop/webview/**/*.js"],
    extends: [js.configs.recommended],
    languageOptions: { sourceType: "script", globals: globals.browser },
    rules: { ...sharedRules },
  },
  {
    files: ["**/*.mjs"],
    extends: [js.configs.recommended],
    languageOptions: { sourceType: "module", globals: globals.node },
    rules: { ...sharedRules, "no-undef": "off" },
  },
  {
    files: ["**/*.cjs"],
    extends: [js.configs.recommended],
    languageOptions: { sourceType: "commonjs", globals: globals.node },
    rules: { ...sharedRules },
  },
);
