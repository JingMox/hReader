// Extension bundle build: esbuild each runtime entry straight into dist/, copy the
// static shell files, and generate the icon PNGs. dist/ is gitignored; the output is
// what "load unpacked" reads.
//
// Bundle audit: the extension must not depend on Node builtins at runtime — every
// emitted file is scanned for the shapes a Node dependency would leave behind
// (require/import.meta/node:/process globals). serialize.js additionally must stay a
// classic script (no import/export tokens): its last statement's completion value is
// what chrome.scripting.executeScript reports back.

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

import { build } from "esbuild";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = dirname(scriptsDir);
const distDir = join(pkgDir, "dist");

const SRC_ENTRIES = [
  ["src/serialize-entry.ts", "serialize.js"],
  ["src/background.ts", "background.js"],
  ["src/popup.ts", "popup.js"],
];

const STATIC_FILES = ["manifest.json", "popup.html", "popup.css"];

// ---- deterministic PNG encoder (truecolor, filter 0) ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = (c >>> 0) & 0xffffffff;
  }
  return table;
})();

const crc32Of = (bytes) => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

const pngChunk = (type, data) => {
  const out = new Uint8Array(8 + data.length + 4);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32Of(out.subarray(4, 8 + data.length)));
  return out;
};

const pngEncode = (width, height, rgb) => {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = new Uint8Array(height * (1 + 3 * width));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + 3 * width);
    raw[row] = 0;
    raw.set(rgb(y), row + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", new Uint8Array()),
  ]);
};

// ---- "hr" monogram: white pixel glyphs on a dark tile ----

const GLYPHS = {
  h: ["#...", "#...", "###.", "#..#", "#..#", "#..#", "#..#"],
  r: ["....", "....", "###.", "#..#", "#...", "#...", "#..."],
};

const paintIcon = (size) => {
  const bg = [0x1f, 0x29, 0x37];
  const fg = [0xf8, 0xfa, 0xfc];
  const cells = [GLYPHS.h, GLYPHS.r];
  const cell = Math.max(1, Math.floor(size / 12));
  const glyphW = cells.length * 4 + (cells.length - 1);
  const offX = Math.floor((size - glyphW * cell) / 2);
  const offY = Math.floor((size - 7 * cell) / 2);
  const lit = (x, y) => {
    const gx = x - offX;
    const gy = y - offY;
    if (gx < 0 || gy < 0) return false;
    const col = Math.floor(gx / cell);
    const row = Math.floor(gy / cell);
    if (row >= 7 || col >= glyphW) return false;
    const glyph = cells[Math.floor(col / 5)];
    if (glyph === undefined || col % 5 === 4) return false;
    return glyph[row]?.[col % 5] === "#";
  };
  return pngEncode(size, size, (y) => {
    const row = new Uint8Array(3 * size);
    for (let x = 0; x < size; x += 1) row.set(lit(x, y) ? fg : bg, 3 * x);
    return row;
  });
};

rmSync(distDir, { recursive: true, force: true });
mkdirSync(join(distDir, "icons"), { recursive: true });

for (const [entry, outfile] of SRC_ENTRIES) {
  const source = join(pkgDir, entry);
  if (!existsSync(source)) continue;
  await build({
    entryPoints: [source],
    outfile: join(distDir, outfile),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    logLevel: "warning",
  });
}

for (const file of STATIC_FILES) {
  const source = join(pkgDir, file);
  if (existsSync(source)) copyFileSync(source, join(distDir, file));
}

for (const size of [16, 48, 128]) {
  writeFileSync(join(distDir, "icons", `${size}.png`), paintIcon(size));
}

const NODE_TELLS = [/\brequire\s*\(/u, /\bimport\.meta\b/u, /\bprocess\.(env|cwd|argv|platform)/u];
for (const [, outfile] of SRC_ENTRIES) {
  const out = join(distDir, outfile);
  if (!existsSync(out)) continue;
  const code = readFileSync(out, "utf8");
  for (const tell of NODE_TELLS) {
    if (tell.test(code)) throw new Error(`${outfile}: Node-bound shape ${tell} in browser bundle`);
  }
  if (/from\s+"node:/u.test(code) || /\bimport\s+"node:/u.test(code)) {
    throw new Error(`${outfile}: node: import in browser bundle`);
  }
}
const serializeOut = join(distDir, "serialize.js");
if (existsSync(serializeOut)) {
  const code = readFileSync(serializeOut, "utf8");
  if (/^\s*(import|export)\s/mu.test(code)) {
    throw new Error("serialize.js must stay a classic script (no import/export statements)");
  }
}
