// Lets subprocess fixtures load the TS sources (Node strips types but does not
// resolve extensionless relative imports). Fixtures must run the real sources:
// testing atomic writes against a re-implemented copy would be testing
// ourselves.

import { existsSync } from "node:fs";
import { registerHooks } from "node:module";

const TS_EXTENSION = /\.[cm]?[jt]sx?$/u;

let hooksRegistered = false;

const CANDIDATES = [".ts", "/index.ts"];

const relativeToTs = (specifier, parentUrl) => {
  if (parentUrl === undefined || !specifier.startsWith(".")) return undefined;
  if (TS_EXTENSION.test(specifier)) return undefined;
  for (const suffix of CANDIDATES) {
    const candidate = new URL(`${specifier}${suffix}`, parentUrl);
    if (existsSync(candidate)) return candidate.href;
  }
  return undefined;
};

const registerTsResolution = () => {
  if (hooksRegistered) return;
  registerHooks({
    resolve: (specifier, context, nextResolve) => {
      const url = relativeToTs(specifier, context.parentURL);
      return url === undefined ? nextResolve(specifier, context) : { url, shortCircuit: true };
    },
  });
  hooksRegistered = true;
};

/** `path` resolves relative to this file (`fixtures/`); returns the source module. */
export const loadSrc = (path) => {
  registerTsResolution();
  return import(new URL(path, import.meta.url).href);
};
