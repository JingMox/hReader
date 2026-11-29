// This layer pins the trust anchor: EXTENSION_ID must stay derived from the
// public key pinned in the extension's source manifest — Chrome computes the
// id as letters(a..p) over the first 16 bytes of SHA-256(manifest key DER).
// If the manifest `key` is ever rotated, this test forces the constant to
// move with it (and the private half is never on disk anywhere).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { EXTENSION_ID } from "../src/native-host/extension-id";

const MANIFEST = fileURLToPath(new URL("../../browser-extension/manifest.json", import.meta.url));

const idFromManifestKey = (base64Key: string): string => {
  const der = Buffer.from(base64Key, "base64");
  const hex = createHash("sha256").update(der).digest("hex").slice(0, 32);
  // '0'..'9' → 'a'..'j', 'a'..'f' → 'k'..'p'
  return Array.from(hex)
    .map((c) => String.fromCharCode(c.charCodeAt(0) + (c <= "9" ? 49 : 10)))
    .join("");
};

describe("EXTENSION_ID", () => {
  it("should equal the id derived from the extension manifest's pinned key", () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as { key?: string };
    expect(typeof manifest.key).toBe("string");
    expect(idFromManifestKey(manifest.key ?? "")).toBe(EXTENSION_ID);
  });

  it("should be a 32-char id over the a..p alphabet", () => {
    expect(EXTENSION_ID).toMatch(/^[a-p]{32}$/u);
  });
});
