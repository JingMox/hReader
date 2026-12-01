// This layer owns: character-level diff of two texts; pure functions, zero dependencies, zero IO.
// **The performance limits are written in comments because they decide whether the main thread locks up**: beyond 20 000 chars per side there is no character-level LCS.

export type ChunkKind = "same" | "ins" | "del";

export interface TextChunk {
  readonly kind: ChunkKind;
  readonly text: string;
}

/** Cell-count cap for character-level comparison: `(n+1)*(m+1) <= 8_000_000` (4 bytes per cell, ≈32 MB).
 * Why not a character count: a `20 000 × 20 000` table is 1.5 GB (audit item #10: text clipping); capping cells stops it before allocation. */
const DIFF_CELL_LIMIT = 8_000_000;

/** Character cap: checked before the cell-count gate; a single block longer than it degrades immediately. */
export const DIFF_CHAR_LIMIT = 20_000;

export interface DiffResult {
  readonly chunks: readonly TextChunk[];
  readonly degraded: boolean;
}

const pushChunk = (chunks: TextChunk[], kind: ChunkKind, text: string): void => {
  if (text === "") return; // zero-length chunks never leak out
  const last = chunks[chunks.length - 1];
  if (last?.kind === kind) {
    chunks[chunks.length - 1] = { kind, text: last.text + text };
    return;
  }
  chunks.push({ kind, text });
};

/** The only entry for table reads/writes: `getUint32` returns a definite `number` (no "out-of-bounds default" branch). */
const cellAt = (view: DataView, index: number): number => view.getUint32(index * 4, true);

/** One row of the LCS table: `table[i][j] = diagonal+1 when equal, else max of below/right`. */
const fillRow = (input: {
  readonly view: DataView;
  readonly before: string;
  readonly after: string;
  readonly i: number;
  readonly cols: number;
}): void => {
  const { view, before, after, i, cols } = input;
  for (let j = after.length - 1; j >= 0; j -= 1) {
    const same = before.charCodeAt(i) === after.charCodeAt(j);
    const value = same
      ? cellAt(view, (i + 1) * cols + j + 1) + 1
      : Math.max(cellAt(view, (i + 1) * cols + j), cellAt(view, i * cols + j + 1));
    view.setUint32((i * cols + j) * 4, value, true);
  }
};

/** Classic LCS length table + backtrack; only runs on inputs with ≤ 8 000 000 cells (enforced by `diffText`). */
const lcsDiff = (before: string, after: string): TextChunk[] => {
  const rows = before.length + 1;
  const cols = after.length + 1;
  const view = new DataView(new ArrayBuffer(rows * cols * 4));
  const at = (i: number, j: number): number => cellAt(view, i * cols + j);
  for (let i = before.length - 1; i >= 0; i -= 1) {
    fillRow({ view, before, after, i, cols });
  }
  const chunks: TextChunk[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before.charCodeAt(i) === after.charCodeAt(j)) {
      pushChunk(chunks, "same", before.charAt(i));
      i += 1;
      j += 1;
    } else if (at(i + 1, j) >= at(i, j + 1)) {
      pushChunk(chunks, "del", before.charAt(i));
      i += 1;
    } else {
      pushChunk(chunks, "ins", after.charAt(j));
      j += 1;
    }
  }
  pushChunk(chunks, "del", before.slice(i));
  pushChunk(chunks, "ins", after.slice(j));
  return chunks;
};

/** Out-of-bounds index yields an empty string (`slice` semantics), replacing the `lines[index] ?? ""` default branch. */
const textAt = (lines: readonly string[], index: number): string =>
  lines.slice(index, index + 1).join("");

/** Degraded path: split on **real line boundaries** (the newline sticks to the end of the previous line); rejoining must reproduce the input verbatim. */
const paragraphDiff = (before: string, after: string): TextChunk[] => {
  const left = before.split(/(?<=\n)/u);
  const right = after.split(/(?<=\n)/u);
  const chunks: TextChunk[] = [];
  const max = Math.max(left.length, right.length);
  for (let index = 0; index < max; index += 1) {
    const older = textAt(left, index);
    const newer = textAt(right, index);
    if (older === newer) {
      pushChunk(chunks, "same", older);
      continue;
    }
    pushChunk(chunks, "del", older);
    pushChunk(chunks, "ins", newer);
  }
  return chunks;
};

export const diffText = (before: string, after: string): DiffResult => {
  // First gate: character count (consistent with the exported constant/copy); second gate: LCS cell count (guards against the 1.5 GB of a 20 000×20 000 table).
  const tooLong = after.length > DIFF_CHAR_LIMIT || before.length > DIFF_CHAR_LIMIT;
  const cells = (before.length + 1) * (after.length + 1);
  const degraded = tooLong || cells > DIFF_CELL_LIMIT;
  const chunks = degraded ? paragraphDiff(before, after) : lcsDiff(before, after);
  return { chunks, degraded };
};
