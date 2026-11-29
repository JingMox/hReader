// This layer: the pre-send size gate. Two independent caps, checked on the
// EXACT wire message (base64 assets and all): the host's content budget
// (CAPTURE_LIMITS.totalBytes on utf-8 html + decoded asset bytes) and the
// native-messaging transport cap (64 MiB encoded JSON). One structured refusal
// — too_large — keeps the failure safe (the host would have failed or killed
// the channel anyway) and keeps it distinguishable in the popup.

import { LIMITS } from "./limits";
import type { LandedAsset } from "./assets";

export interface CaptureMessage {
  readonly type: "capture";
  readonly workspace?: string;
  readonly dir: string;
  readonly title: string;
  readonly sourceUrl: string;
  readonly html: string;
  readonly assets: readonly {
    readonly path: string;
    readonly mime: string;
    readonly bytes: string;
  }[];
}

export type GateResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export interface GateLimits {
  readonly totalBytes?: number;
  readonly assets?: number;
  readonly inboundMaxBytes?: number;
}

const utf8 = new TextEncoder();

/**
 * Check the assembled capture message against both caps. Returns a structured
 * refusal with the failing dimension so the popup can name it; `undefined` on
 * pass. Limits are injectable so tests exercise the boundary with small caps.
 */
export const checkCaptureSize = (
  message: CaptureMessage,
  html: string,
  assets: readonly LandedAsset[],
  limits: GateLimits = {},
): GateResult => {
  const totalBytes = limits.totalBytes ?? LIMITS.totalBytes;
  const maxAssets = limits.assets ?? LIMITS.assets;
  const inbound = limits.inboundMaxBytes ?? LIMITS.inboundMaxBytes;
  if (assets.length > maxAssets) {
    return {
      ok: false,
      reason: `assets ${String(assets.length)} exceeds the ${String(maxAssets)} asset cap`,
    };
  }
  let content = utf8.encode(html).length;
  for (const asset of assets) content += asset.bytes.length;
  if (content > totalBytes) {
    return {
      ok: false,
      reason: `content ${String(content)} bytes exceeds the ${String(totalBytes)} byte cap`,
    };
  }
  const wire = utf8.encode(JSON.stringify(message)).length;
  if (wire > inbound) {
    return {
      ok: false,
      reason: `message ${String(wire)} bytes exceeds the ${String(inbound)} byte transport cap`,
    };
  }
  return { ok: true };
};
