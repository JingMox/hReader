// This layer: capture model vocabulary (request, result, capacity limits); pure data types
// and constants, no logic, no IO.

import { TMP_SUFFIX_MAX } from "../io/create";

/** ext4/APFS NAME_MAX — the byte cap a single path segment may occupy on disk. */
const NAME_MAX_BYTES = 255;

/**
 * Hard capacity caps for one capture call. `totalBytes` counts the UTF-8 `html`
 * plus every asset's decoded `bytes`; violations fail with `too_large` before a
 * single byte is written.
 */
export const CAPTURE_LIMITS = {
  /** html + all asset bytes, in bytes (50 MB). */
  totalBytes: 50 * 1024 * 1024,
  /** Assets one capture may carry. */
  assets: 2000,
  /** Per-asset relative path length, in UTF-8 bytes. */
  assetPathBytes: 512,
  /**
   * One asset path segment's UTF-8 byte cap: NAME_MAX minus the longest tail
   * `createNewFile` staging can append to the leaf name (`TMP_SUFFIX_MAX` —
   * a `.NNNNNNNNN` link-staging tmp that writeFileAtomic itself re-stages
   * under `.<uint32 hash>`). Anything past it passes the lexical gates yet
   * lands `io_failure` mid-write on a real fs that a fake fs would accept.
   */
  assetSegmentBytes: NAME_MAX_BYTES - TMP_SUFFIX_MAX,
  /** Slug derived from the title is capped at this many code points. */
  slugCodePoints: 48,
  /** Slug UTF-8 byte cap — leaves room for the `-9999` collision suffix inside `dirSegmentBytes`. */
  slugBytes: 200,
  /** `slug-2` … `slug-9999` collision candidates before the call gives up. */
  slugAttempts: 9999,
  /** One `dir` path segment's length cap in code points (NAME_MAX and hostile-input bound). */
  dirSegmentCodePoints: 64,
  /** One `dir` path segment's length cap in UTF-8 bytes (ext4/APFS NAME_MAX is 255). */
  dirSegmentBytes: NAME_MAX_BYTES,
  /** `dir` total length cap in code points. */
  dirCodePoints: 240,
  /** `dir` nesting cap in path segments. */
  dirSegments: 8,
} as const;

/** One captured asset: `path` is POSIX-relative to the page's `assets/` dir; `mime` is informational (never echoed back into paths). */
export interface CaptureAsset {
  readonly path: string;
  readonly mime: string;
  readonly bytes: Uint8Array;
}

export interface WriteCaptureInput {
  /** Absolute workspace root (the capture's path boundary). */
  readonly workspaceRoot: string;
  /**
   * Target directory, relative to the workspace. `""`/`"."` means the root itself.
   * The whole `dir` is NFC-normalized, then each `/`-separated segment must pass
   * `isCaptureDirSegment`: letters/numbers/marks in any script plus `_`/`-` and
   * single internal spaces — no dots, no `..`, no other separators or
   * control/format characters, bounded in code points and UTF-8 bytes, and never
   * a Windows reserved device name (`CON`, `COM1`, `LPT³`, …).
   */
  readonly dir: string;
  /** Page title; only seeds the directory slug (fallback `page`). */
  readonly title: string;
  /** Optional http/https source URL; stored in doc meta only when valid and credential-free. */
  readonly sourceUrl?: string;
  /** The captured page's HTML; executable content is stripped host-side before landing. */
  readonly html: string;
  readonly assets: readonly CaptureAsset[];
}

export interface WriteCaptureResult {
  /** Forward-slash landing path of `index.html`, relative to the real workspace root. */
  readonly path: string;
}
