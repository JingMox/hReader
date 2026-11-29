// This layer pins the pre-send size gate: the asset-count cap, the content cap
// on utf-8 html + decoded asset bytes, and the 64 MiB native-messaging transport
// cap measured on the exact JSON wire bytes — including a refusal driven by a
// synthetic message that exists only to be measured.

import { describe, expect, it } from "vitest";

import { checkCaptureSize, type CaptureMessage } from "../src/gate.ts";
import type { LandedAsset } from "../src/assets.ts";

const utf8 = new TextEncoder();

const asset = (path: string, size: number): LandedAsset => ({
  path,
  mime: "image/png",
  bytes: new Uint8Array(size).fill(1),
});

const messageOf = (html: string, assets: readonly LandedAsset[]): CaptureMessage => ({
  type: "capture",
  dir: "docs",
  title: "t",
  sourceUrl: "https://a.example/",
  html,
  assets: assets.map((a) => ({ path: a.path, mime: a.mime, bytes: "AAAA" })),
});

describe("checkCaptureSize", () => {
  it("should pass a capture inside every cap", () => {
    const assets = [asset("a.png", 8)];
    const msg = messageOf("<html></html>", assets);
    expect(checkCaptureSize(msg, "<html></html>", assets)).toEqual({ ok: true });
  });

  it("should refuse when the asset count exceeds the cap", () => {
    const assets = [asset("a.png", 1), asset("b.png", 1)];
    const r = checkCaptureSize(messageOf("h", assets), "h", assets, { assets: 1 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("asset cap");
  });

  it("should refuse when utf-8 html plus asset bytes exceed the content cap", () => {
    const assets = [asset("a.png", 10)];
    const html = "é".repeat(6); // 12 utf-8 bytes
    const r = checkCaptureSize(messageOf(html, assets), html, assets, { totalBytes: 21 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("content");
    // boundary: exactly at the cap passes
    expect(checkCaptureSize(messageOf(html, assets), html, assets, { totalBytes: 22 }).ok).toBe(
      true,
    );
  });

  it("should measure the synthetic wire message exactly — pass at the byte boundary, refuse one below", () => {
    const assets = [asset("a.png", 4)];
    const msg = messageOf("<html>x</html>", assets);
    const wireBytes = utf8.encode(JSON.stringify(msg)).length;
    const exact = checkCaptureSize(msg, "<html>x</html>", assets, { inboundMaxBytes: wireBytes });
    expect(exact.ok).toBe(true);
    const under = checkCaptureSize(msg, "<html>x</html>", assets, {
      inboundMaxBytes: wireBytes - 1,
    });
    expect(under.ok).toBe(false);
    if (!under.ok) expect(under.reason).toContain("transport cap");
  });
});
