// This layer: the real-browser probe shared by every tests/chrome suite — one
// `chromeFoundOf` so the override rule and the candidate table cannot drift.
// The table itself is the CLI's own `CHROME_CANDIDATES` (Chrome/Chromium/Edge);
// skip wording and the HREADER_SKIP_CHROME gate stay in `print-skip.ts`.

import { existsSync } from "node:fs";

import { CHROME_CANDIDATES } from "../../packages/cli/src/chrome/candidates.ts";

/**
 * `HREADER_CHROME` is authoritative once given: a set-but-missing override
 * finds nothing (the CLI then reports `chrome_missing`, and skipping here is
 * pointless). Otherwise the first existing candidate wins — undefined when no
 * browser exists, so callers route through `skipReasonOf` instead of throwing.
 */
export const chromeFoundOf = (): string | undefined => {
  const override = process.env["HREADER_CHROME"];
  if (override !== undefined && override !== "") {
    return existsSync(override) ? override : undefined;
  }
  return CHROME_CANDIDATES.find((path) => existsSync(path));
};
