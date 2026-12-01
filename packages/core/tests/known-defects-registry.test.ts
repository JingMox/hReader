// This layer owns **machine verification of the known-defects registry (KD)**: the repo must not
// contain an unregistered `it.fails`, nor a negative pinning that asserts bad behavior via a
// plain `it`.
// Rules: every `it.fails` must carry `// KD-nn`, every number must be registered in
// `tests/known-defects.ts`, and the unique count must not exceed `KNOWN_DEFECTS_CAP` (a ratchet
// that only decreases). The narrative ledger stays local and is never committed.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { KNOWN_DEFECTS, KNOWN_DEFECTS_CAP } from "./known-defects";

const REPO = join(import.meta.dirname, "../../..");
const PACKAGES = join(REPO, "packages");

interface Offence {
  readonly where: string;
  readonly problem: string;
}

const SELF = join(REPO, "packages/core/tests/known-defects-registry.test.ts");
const NEEDLE = `it.${String()}fails(`;

const testFilesOf = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const path = join(dir, name);
    if (path === SELF) continue;
    if (statSync(path).isDirectory()) testFilesOf(path, out);
    else if (name.endsWith(".ts") && path.includes(`${join("", "tests")}/`)) out.push(path);
  }
  return out;
};

interface Site {
  readonly file: string;
  readonly line: number;
  readonly marker: string | undefined;
}

/** Position of `it.fails(` plus the `// KD-nn` marker in the 2 lines above it. */
const sitesOf = (file: string): Site[] => {
  // This file itself also contains the literal `it.fails(` (the scanner's own check); exclude it to avoid self-reference.
  const lines = readFileSync(file, "utf8").split("\n");
  const sites: Site[] = [];
  for (const [index, text] of lines.entries()) {
    if (!text.includes(NEEDLE)) continue;
    const window = lines.slice(Math.max(0, index - 2), index + 1).join("\n");
    const marker = /\/\/\s*(KD-\d{2})\b/.exec(window)?.[1];
    sites.push({ file: relative(REPO, file), line: index + 1, marker });
  }
  return sites;
};

describe("KD registry · sources match the table", () => {
  const sites = testFilesOf(PACKAGES)
    .filter((file) => file !== import.meta.filename)
    .flatMap(sitesOf);

  it("should find at least one it.fails (otherwise this guard is vacuous)", () => {
    expect(sites.length).toBeGreaterThan(0);
  });

  it("should give every it.fails a KD-nn marker within two lines above it", () => {
    const offences: Offence[] = sites
      .filter((site) => site.marker === undefined)
      .map((site) => ({
        where: `${site.file}:${String(site.line)}`,
        problem: "缺少 // KD-nn 标记",
      }));

    expect(offences).toEqual([]);
  });

  it("should register every marker in tests/known-defects.ts", () => {
    const registered = KNOWN_DEFECTS.map((defect) => defect.id);
    const offences: Offence[] = sites
      .filter((site) => site.marker !== undefined && !registered.includes(site.marker))
      .map((site) => ({
        where: `${site.file}:${String(site.line)}`,
        problem: `${String(site.marker)} 不在登记表里`,
      }));

    expect(offences).toEqual([]);
  });
});

describe("KD registry · cap", () => {
  const sites = testFilesOf(PACKAGES).flatMap(sitesOf);

  it("should keep the registry free of entries that no longer have an it.fails", () => {
    const markers = new Set(sites.map((site) => site.marker));
    const stale = KNOWN_DEFECTS.filter((defect) => !markers.has(defect.id)).map(
      (defect) => defect.id,
    );

    expect(stale).toEqual([]);
  });

  it("should keep the unique KD count at or below KNOWN_DEFECTS_CAP", () => {
    const unique = new Set(sites.map((site) => site.marker));
    const ids = KNOWN_DEFECTS.map((defect) => defect.id);

    expect(ids).toHaveLength(KNOWN_DEFECTS_CAP);
    expect(unique.size).toBeLessThanOrEqual(KNOWN_DEFECTS_CAP);
    expect(ids).toHaveLength(new Set(ids).size);
  });

  it("should give every entry a KD-nn shaped id and a one-line English summary", () => {
    const offences: Offence[] = KNOWN_DEFECTS.flatMap((defect) => {
      const problems: string[] = [];
      if (!/^KD-\d{2}$/u.test(defect.id)) problems.push(`id is not KD-nn shaped: ${defect.id}`);
      if (defect.summary.trim().length === 0 || defect.summary.includes("\n"))
        problems.push("summary must be a single non-empty English line");
      return problems.map((problem) => ({ where: defect.id, problem }));
    });

    expect(offences).toEqual([]);
  });
});

// ---- Negative pinning ban ----
// Defects may only be pinned via `it.fails` + the KD table; asserting "the bad behavior is still
// there" inside a plain `it` is always an offence.
// The machine-checkable part: a case title carries a marker word like "today" or "still broken"
// yet is written as a plain `it`.
const NEGATIVE_TITLE = /today|现状|钉住缺陷|仍是坏的|仍然是坏的/iu;

const plainTitlesOf = (file: string): { file: string; line: number; title: string }[] => {
  const lines = readFileSync(file, "utf8").split("\n");
  return lines.flatMap((text, index) => {
    const match = /^\s*it\((?:"([^"]+)"|'([^']+)')/u.exec(text);
    const title = match?.[1] ?? match?.[2];
    return title === undefined ? [] : [{ file: relative(REPO, file), line: index + 1, title }];
  });
};

describe("negative pinning ban", () => {
  it("should never pin a defect with a plain it(): use it.fails + KD instead", () => {
    const offences = testFilesOf(PACKAGES)
      .flatMap(plainTitlesOf)
      .filter((site) => NEGATIVE_TITLE.test(site.title))
      .map((site) => `${site.file}:${String(site.line)} → ${site.title}`);

    expect(offences).toEqual([]);
  });
});
