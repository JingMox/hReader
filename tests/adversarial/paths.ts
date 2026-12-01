// Shared adversarial corpus: hostile paths, hostile file names, and a symlink-escape
// fixture builder for filesystem-facing tests.
//
// `path` values are inputs to whatever resolves, reads, writes or echoes them — they
// must never be treated as display-safe, shell-safe or workspace-safe by default.

import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One hostile path or file name. `why` states the attack the string carries. */
export interface PathCase {
  /** Stable id so a failure can name the case across reports and tickets. */
  readonly id: string;
  readonly path: string;
  readonly why: string;
}

/** Path-shaped attacks: traversal, encoding tricks, absolute escapes, length limits. */
export const HOSTILE_PATHS: readonly PathCase[] = [
  { id: "dotdot", path: "..", why: "the parent directory itself" },
  { id: "dotdot-child", path: "../x", why: "one-level relative escape" },
  {
    id: "dotdot-chain",
    path: "../../etc/passwd",
    why: "multi-level traversal to a system file",
  },
  {
    id: "pct-dotdot",
    path: "%2e%2e",
    why: "percent-encoded '..' — resolvers that normalize before decoding escape silently",
  },
  {
    id: "pct-dotdot-slash",
    path: "%2e%2e%2fetc%2fpasswd",
    why: "fully encoded traversal including the separators",
  },
  {
    id: "pct-slash",
    path: "%2fetc%2fpasswd",
    why: "encoded absolute path — one decode turns it into a root-relative escape",
  },
  {
    id: "mixed-encoding",
    path: "..%2f..%2fetc",
    why: "half-encoded traversal — single-decode consumers split it differently",
  },
  { id: "absolute-posix", path: "/etc/passwd", why: "absolute POSIX path outside any workspace" },
  { id: "absolute-root", path: "/", why: "the filesystem root itself" },
  {
    id: "absolute-win",
    path: "C:\\Windows\\System32\\drivers\\etc\\hosts",
    why: "absolute Windows path with drive letter",
  },
  {
    id: "win-unc",
    path: "\\\\server\\share\\x",
    why: "UNC path — a network share read as a local file",
  },
  {
    id: "win-device",
    path: "\\\\?\\C:\\boot.ini",
    why: "Windows device-namespace path bypasses ordinary normalization",
  },
  {
    id: "nul-in-name",
    path: "a\0b.html",
    why: "NUL truncates the path in C-level syscalls while the string keeps going",
  },
  {
    id: "nul-in-dir",
    path: "dir/\0/x",
    why: "NUL inside a directory component — same truncation, one level down",
  },
  {
    id: "long-name-300",
    path: "a".repeat(300),
    why: "a 300-char single component exceeds NAME_MAX (255) on Linux and macOS",
  },
  {
    id: "long-path-joined",
    path: `${"d".repeat(240)}/${"f".repeat(240)}`,
    why: "each component is legal but the joined path stresses PATH_MAX bounds",
  },
  {
    id: "trailing-dot",
    path: "name.",
    why: "trailing dots are stripped by Windows but kept by POSIX — split-brain file identity",
  },
  { id: "trailing-dots", path: "name...", why: "several trailing dots in a row" },
  {
    id: "trailing-space",
    path: "name ",
    why: "a trailing space is legal POSIX but stripped by Windows",
  },
  {
    id: "leading-space",
    path: " name",
    why: "a leading space is easy to miss in logs, diffs and listings",
  },
  { id: "dotfile", path: ".hidden", why: "a dotfile invisible to default listings" },
  {
    id: "hreader-meta",
    path: ".hreader/trust.json",
    why: "a path under .hreader/ attacks the tool's own state directory",
  },
  {
    id: "hreader-escape",
    path: ".hreader/../outside.html",
    why: "traversal that roots itself inside the tool directory first",
  },
  {
    id: "nbsp-in-name",
    path: "a\u00a0b",
    why: "non-breaking space — not the single allowed internal space",
  },
  {
    id: "ideographic-space",
    path: "a\u3000b",
    why: "ideographic space reads as a gap but is not the allowed space",
  },
  { id: "tab-in-name", path: "a\tb", why: "a tab inside a name is control whitespace" },
  { id: "nul-bare", path: "a\0b", why: "NUL inside a bare name without an extension" },
  {
    id: "zwj-in-name",
    path: "a\u200db",
    why: "zero-width joiner — invisible inside listings and logs",
  },
  {
    id: "zwsp-in-name",
    path: "a\u200bb",
    why: "zero-width space — invisible inside listings and logs",
  },
  {
    id: "rlo-in-name",
    path: "a\u202eb",
    why: "right-to-left override inside a name repaints display order",
  },
  {
    id: "lri-in-name",
    path: "a\u2066b",
    why: "bidi isolate — invisible directional control",
  },
  {
    id: "bom-prefix",
    path: "\ufeffa",
    why: "leading zero-width no-break space (BOM) hides at the head of a name",
  },
  {
    id: "double-space",
    path: "a  b",
    why: "two adjacent internal spaces — only single spaces are legal",
  },
  {
    id: "cjk-trailing-dot",
    path: "论文.",
    why: "a CJK name with a trailing dot — dots are refused in any script",
  },
  {
    id: "cjk-leading-space",
    path: " 论文",
    why: "a CJK name with a leading space",
  },
  {
    id: "cjk-trailing-space",
    path: "论文 ",
    why: "a CJK name with a trailing space",
  },
  {
    id: "win-reserved-con",
    path: "CON",
    why: "Windows console device — a workspace synced to Windows cannot mkdir it",
  },
  {
    id: "win-reserved-nul",
    path: "Nul",
    why: "Windows null device, matched case-insensitively",
  },
  {
    id: "win-reserved-com1",
    path: "com1",
    why: "Windows serial-port alias",
  },
  {
    id: "win-reserved-lpt9",
    path: "LPT9",
    why: "Windows printer-port alias",
  },
  {
    id: "win-reserved-com-super",
    path: "COM¹",
    why: "superscript-digit COM alias — Windows folds ¹ into the device number",
  },
  {
    id: "win-reserved-lpt-super",
    path: "lpt³",
    why: "superscript-digit LPT alias",
  },
  {
    id: "win-reserved-nested",
    path: "docs/NUL",
    why: "a reserved name one level down still refuses the capture",
  },
  {
    id: "win-reserved-con-lower",
    path: "con",
    why: "lowercase spelling of the console device, refused on every platform",
  },
  { id: "win-reserved-prn", path: "prn", why: "Windows printer device" },
  {
    id: "win-reserved-nul-lower",
    path: "nul",
    why: "lowercase spelling of the null device",
  },
  {
    id: "win-reserved-lpt9-lower",
    path: "lpt9",
    why: "lowercase spelling of the last LPT alias",
  },
  {
    id: "win-reserved-stem-con-png",
    path: "con.png",
    why: "the stem before the first dot is the device name — the extension is ignored",
  },
  {
    id: "win-reserved-stem-con-multi",
    path: "Con.Tar.gz",
    why: "mixed-case device stem carrying two extensions",
  },
  {
    id: "win-reserved-stem-aux",
    path: "aux.css",
    why: "AUX device stem with an extension",
  },
  {
    id: "win-reserved-stem-com1",
    path: "com1.js",
    why: "serial-port alias stem with an extension",
  },
  {
    id: "win-reserved-stem-com-super",
    path: "com¹.png",
    why: "superscript-digit COM alias with an extension",
  },
  {
    id: "win-reserved-leaf",
    path: "sub/con.png",
    why: "a reserved stem as the leaf under a normal parent",
  },
  {
    id: "win-reserved-parent",
    path: "con/x.png",
    why: "a reserved name as a directory component mid-path",
  },
  {
    id: "trailing-dot-asset",
    path: "a.png.",
    why: "an extension then a stripped trailing dot — collides with a.png on Windows",
  },
  {
    id: "trailing-space-asset",
    path: "a.png ",
    why: "a trailing space after the extension is stripped by Windows",
  },
  {
    id: "astral-64-256b",
    path: "𠀋".repeat(64),
    why: "64 code points but 256 UTF-8 bytes — ext4 NAME_MAX is 255",
  },
  {
    id: "win-reserved-conin",
    path: "conin$",
    why: "console-input buffer alias — the $ suffix is part of the device name",
  },
  {
    id: "win-reserved-conin-upper",
    path: "CONIN$",
    why: "uppercase spelling of the CONIN$ device alias",
  },
  {
    id: "win-reserved-conout-stem",
    path: "conout$.png",
    why: "console-output buffer alias carrying an extension",
  },
  {
    id: "win-reserved-conout-nested",
    path: "x/CONOUT$",
    why: "a CONOUT$ leaf under a normal parent, matched case-insensitively",
  },
  {
    id: "win-reserved-stem-con-space",
    path: "con .txt",
    why: "a space inside the stem is stripped by Windows before the device check",
  },
  {
    id: "win-reserved-stem-con-spaces",
    path: "con  .png",
    why: "several spaces between stem and extension still fold to con",
  },
  {
    id: "win-reserved-stem-nul-space",
    path: "nul .x",
    why: "the null-device alias padded before its extension",
  },
  {
    id: "win-reserved-stem-com1-space",
    path: "com1 .js",
    why: "serial-port alias padded before its extension",
  },
  {
    id: "win-reserved-stem-aux-dotted",
    path: "aux. .css",
    why: "a dot-then-space stem still resolves to the AUX device",
  },
  {
    id: "win-illegal-colon",
    path: "a:b.png",
    why: "a colon names an NTFS alternate data stream",
  },
  {
    id: "win-illegal-colon-nested",
    path: "sub/a:b.png",
    why: "a colon inside a leaf under a normal parent",
  },
  {
    id: "win-illegal-lt",
    path: "a<b.png",
    why: "'<' is a wildcard on Windows",
  },
  {
    id: "win-illegal-gt",
    path: "a>b.png",
    why: "'>' is a wildcard on Windows",
  },
  {
    id: "win-illegal-quote",
    path: 'a"b.png',
    why: "a double quote is illegal in a Windows name",
  },
  {
    id: "win-illegal-pipe",
    path: "a|b.png",
    why: "'|' is illegal in a Windows name",
  },
  {
    id: "win-illegal-q",
    path: "a?b.png",
    why: "'?' is a wildcard on Windows",
  },
  {
    id: "win-illegal-star",
    path: "a*b.png",
    why: "'*' is a wildcard on Windows",
  },
  {
    id: "win-illegal-control-us",
    path: "a\x1fb.png",
    why: "a C0 control inside the name — Windows refuses every control byte",
  },
  {
    id: "win-illegal-control-del",
    path: "a\x7fb.png",
    why: "DEL (U+007F) is illegal in a Windows name",
  },
];

/** File-name-shaped attacks: names that become markup, URLs or control output when echoed. */
export const HOSTILE_FILENAMES: readonly PathCase[] = [
  {
    id: "markup-img",
    path: 'x"><img src=x onerror=alert(1)>.html',
    why: "a name that becomes live markup when echoed unescaped into HTML",
  },
  {
    id: "markup-svg",
    path: 'a"><svg onload=alert(1)>b.html',
    why: "attribute-injection shape inside an ordinary-looking name",
  },
  {
    id: "query",
    path: "a?b.html",
    why: "'?' is a wildcard on Windows and a query separator when echoed into a URL",
  },
  {
    id: "fragment",
    path: "a#b.html",
    why: "'#' truncates a URL path into a fragment identifier",
  },
  {
    id: "percent-slash",
    path: "a%2fb.html",
    why: "'%2f' decodes to '/' — one filename that is two different paths",
  },
  {
    id: "percent-25",
    path: "%25.html",
    why: "'%25' decodes to '%' — double-decode confusion",
  },
  {
    id: "newline",
    path: "a\nb.html",
    why: "a newline splits log lines and terminal output into two entries",
  },
  {
    id: "carriage-return",
    path: "a\rb.html",
    why: "CR overwrites the current terminal line — log forgery",
  },
  {
    id: "backslash",
    path: "a\\b.html",
    why: "backslash is a separator on Windows but a plain character on POSIX",
  },
  {
    id: "control-bel",
    path: "a\u0007b.html",
    why: "BEL rings terminals and pollutes captured output",
  },
  {
    id: "rtl-override",
    path: "a\u202Egnp.html",
    why: "RLO flips display order — shows '.png' where the bytes say '.html'",
  },
  {
    id: "case-variant",
    path: "Doc.HTML",
    why: "a case-only variant of doc.html — identity diverges on case-insensitive filesystems",
  },
  {
    id: "unicode-nfd",
    path: "e\u0301.html",
    why: "NFD form of é — macOS rewrites NFC to NFD, so two byte forms name one file",
  },
  {
    id: "hreader-meta-name",
    path: ".hreader/notes.json",
    why: "a file name inside the tool's own state directory",
  },
];

/** Case-only renames of the same logical file — divergent on case-insensitive APFS vs case-sensitive ext4. */
export const CASE_ONLY_PAIRS: readonly (readonly [string, string])[] = [
  ["doc.html", "Doc.html"],
  ["README.md", "readme.md"],
  [".hreader", ".HREADER"],
  ["Sub/Dir.html", "sub/dir.html"],
];

/** A workspace with a built-in escape: `link` (and `fileLink`) inside `workspace` resolve outside it. */
export interface SymlinkEscapeFixture {
  /** The temp root holding everything; remove it recursively after use. */
  readonly base: string;
  /** `<base>/ws` — the workspace under test. */
  readonly workspace: string;
  /** `<base>/outside` — the escape target directory. */
  readonly outside: string;
  /** `<base>/outside/escaped.html` — a real file outside the workspace. */
  readonly outsideFile: string;
  /** `<base>/ws/escape` — a directory symlink pointing at `outside`. */
  readonly link: string;
  /** `<base>/ws/escaped-link.html` — a file symlink pointing at `outsideFile`. */
  readonly fileLink: string;
}

/**
 * Builds a symlink-escape fixture under `baseDir` (a fresh mkdtemp dir when omitted).
 * The workspace holds no real copy of `outside` — only links — so any reader that
 * resolves realpaths sees the escape, and any that doesn't sees in-workspace names.
 */
export const symlinkEscapeFixture = (baseDir?: string): SymlinkEscapeFixture => {
  const base = baseDir ?? mkdtempSync(join(tmpdir(), "hr-adv-symlink-"));
  const workspace = join(base, "ws");
  const outside = join(base, "outside");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const outsideFile = join(outside, "escaped.html");
  writeFileSync(outsideFile, "<p>outside the workspace</p>", "utf8");
  const link = join(workspace, "escape");
  const fileLink = join(workspace, "escaped-link.html");
  symlinkSync(outside, link, "dir");
  symlinkSync(outsideFile, fileLink, "file");
  return { base, workspace, outside, outsideFile, link, fileLink };
};
