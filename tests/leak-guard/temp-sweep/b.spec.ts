import { existsSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("worker home B sits inside the run root and is usable", () => {
  expect(homedir().startsWith(join(tmpdir(), "hreader-test-run-"))).toBe(true);
  writeFileSync(join(homedir(), "used.txt"), "x");
  expect(existsSync(join(homedir(), "used.txt"))).toBe(true);
});
