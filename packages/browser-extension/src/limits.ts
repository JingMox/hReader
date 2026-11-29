// This layer: the capture pipeline's capacity vocabulary, kept in lockstep with the
// host's contracts.ts (CAPTURE_LIMITS) and protocol.ts (INBOUND_MAX_BYTES) by hand —
// the bundle cannot import them (they pull Node builtins in), so the extension carries
// its own copy and the tests pin the values against the host side.

export const LIMITS = {
  /** Chrome's own native-messaging inbound cap (64 MiB) — the serialized capture message must fit. */
  inboundMaxBytes: 64 * 1024 * 1024,
  /** UTF-8 html + every decoded asset byte (50 MB) — the host's CAPTURE_LIMITS.totalBytes. */
  totalBytes: 50 * 1024 * 1024,
  /** Assets one capture may carry — the host's CAPTURE_LIMITS.assets. */
  assets: 2000,
  /** A single fetched asset past this size is skipped, never stored. */
  perAssetBytes: 20 * 1024 * 1024,
  /** Srcset candidates considered across the whole page. */
  srcsetCandidates: 10_000,
  /** url()/@import tokens processed per stylesheet. */
  cssUrlsPerSheet: 5000,
  /** @import recursion depth counted from the first fetched sheet. */
  importDepth: 5,
  /** data: URLs up to this size stay inline instead of becoming assets. */
  inlineDataMaxBytes: 1024 * 1024,
  /** Per-asset fetch timeout. */
  assetTimeoutMs: 30_000,
} as const;
