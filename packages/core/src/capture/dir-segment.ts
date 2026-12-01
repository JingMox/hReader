// This layer: the capture `dir` segment allowlist — pure validation, no IO.

import { encodeUtf8 } from "../io/bytes";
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
 * Windows device names a segment may never spell. Win32 routes a bare
 * `CON`/`PRN`/`AUX`/`NUL`/`COM1..9`/`LPT1..9` (and `COM0`/`LPT0`) name to a
 * device rather than a directory — `mkdir` fails there — the console's input
 * and output buffers are the literal `CONIN$`/`CONOUT$`, and Windows folds the
 * superscript digits `¹²³` into the device number, so `COM¹` is `COM1`. A
 * workspace can be synced to Windows, so the refusal applies on EVERY
 * platform. The match is the whole segment, ASCII case-insensitive:
 * `con` and `Con` are equally refused, `console`/`com10`/`con 1` are not
 * device names at all.
 */
const WINDOWS_RESERVED: ReadonlySet<string> = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com0",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt0",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
  "com¹",
  "com²",
  "com³",
  "lpt¹",
  "lpt²",
  "lpt³",
  "conin$",
  "conout$",
]);

/**
 * Whole-segment, case-insensitive match against `WINDOWS_RESERVED` — exported
 * (module-internal) so `slugOf` can deflect a reserved slug to `<name>-page`
 * instead of producing a dir Windows cannot hold, and so `write.ts` can refuse
 * an asset path whose stem spells a device name.
 */
export const isReservedDirSegment = (segment: string): boolean =>
  WINDOWS_RESERVED.has(segment.toLowerCase());

/**
 * A `dir` segment is valid iff it already equals its own NFC form (the writer
 * normalizes `dir` before validating and listTargets normalizes each listed
 * name, so callers may hold either spelling — the validator itself judges the
 * string as given, never silently rewriting it), carries no `.` anywhere (so
 * `.`/`..`/hidden/tool dirs need no special cases), fits the code-point cap
 * AND the UTF-8 byte cap (ext4 and APFS bound a name at 255 bytes, and 64
 * astral code points spell 256), spells only the allowlist above, and is not
 * a Windows reserved device name. Other whitespace — tabs, NBSP, ideographic
 * space — is refused, as are empty segments and leading, trailing or doubled
 * spaces.
 */
export const isCaptureDirSegment = (segment: string): boolean =>
  segment !== "" &&
  segment === segment.normalize("NFC") &&
  !segment.includes(".") &&
  Array.from(segment).length <= CAPTURE_LIMITS.dirSegmentCodePoints &&
  encodeUtf8(segment).length <= CAPTURE_LIMITS.dirSegmentBytes &&
  DIR_SEGMENT.test(segment) &&
  !isReservedDirSegment(segment);
