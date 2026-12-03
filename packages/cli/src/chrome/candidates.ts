// This layer: the one ordered system-browser probe table — shared by the CLI
// render path, the real-browser test harnesses, and the e2e scripts so the
// candidates (Chrome first, then Chromium, then Edge) can never drift apart.

/**
 * Probe order: macOS Chrome, Linux Chrome, Linux Chromium, macOS Edge, Linux
 * Edge (`microsoft-edge` before `-stable`). An env override
 * (`HREADER_CHROME`/`CHROME_BIN`, caller-dependent) is checked BEFORE this
 * list by each caller — the table holds no env entries.
 */
export const CHROME_CANDIDATES: readonly string[] = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/microsoft-edge",
  "/usr/bin/microsoft-edge-stable",
];
