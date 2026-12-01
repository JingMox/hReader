import { existsSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("should keep worker home B inside the run root and usable", () => {
  expect(homedir().startsWith(join(tmpdir(), "hreader-test-run-"))).toBe(true);
  writeFileSync(join(homedir(), "used.txt"), "x");
  expect(existsSync(join(homedir(), "used.txt"))).toBe(true);
});
