// This layer: the capture `dir` segment allowlist — pure validation, no IO.

import { CAPTURE_LIMITS } from "./contracts";

/**
 * One `dir` segment is letters, numbers and marks in ANY script plus `_` and
 * `-`, with single internal ASCII spaces allowed between them. Letters that
 * only exist in compatibility forms (fullwidth, ligatures) still count as
 * letters — the check is a Unicode property test, not an ASCII lookalike rule.
 * `\p{Cc}` and `\p{Cf}` (NUL, controls, ZWJ/ZWNJ/ZWSP, bidi overrides and
 * isolates, BOM) can never spell the allowed charset, so they need no list of
 * their own.
 */
const DIR_SEGMENT = /^[\p{L}\p{N}\p{M}_-]+(?: [\p{L}\p{N}\p{M}_-]+)*$/u;

/**
 * A `dir` segment is valid iff it already equals its own NFC form (the writer
 * normalizes `dir` before validating and listTargets normalizes each listed
 * name, so callers may hold either spelling — the validator itself judges the
 * string as given, never silently rewriting it), carries no `.` anywhere (so
 * `.`/`..`/hidden/tool dirs need no special cases), fits the code-point cap,
 * and spells only the allowlist above. Other whitespace — tabs, NBSP,
 * ideographic space — is refused, as are empty segments and leading, trailing
 * or doubled spaces.
 */
export const isCaptureDirSegment = (segment: string): boolean =>
  segment !== "" &&
  segment === segment.normalize("NFC") &&
  !segment.includes(".") &&
  Array.from(segment).length <= CAPTURE_LIMITS.dirSegmentCodePoints &&
  DIR_SEGMENT.test(segment);
