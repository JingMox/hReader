// Machine-readable half of the known-defects registry (KD): every negatively pinned case must
// carry a `// KD-nn` marker and have a same-numbered entry here; the table must also not keep
// stale entries that no longer have a pinning case. `KNOWN_DEFECTS_CAP` is a ratchet that only
// decreases. The detailed narrative stays local (a defect ledger that is not committed); this
// file must be publishable — each entry is a single one-line English summary.
// Note: the registry scanner greps every .ts under tests/ for the test-call literal, so the
// comments in this file must not spell out that call form.

export interface KnownDefect {
  /** Inline marker of the case pinning this defect (`// KD-nn`). */
  readonly id: string;
  /** One-line English summary of this confirmed, not-yet-fixed defect. */
  readonly summary: string;
}

/** Cap on registry entries (a ratchet that only decreases): adding a new entry requires lowering it first. */
export const KNOWN_DEFECTS_CAP = 8;

export const KNOWN_DEFECTS: readonly KnownDefect[] = [
  {
    id: "KD-01",
    summary:
      "Derived model folds NBSP / ideographic space instead of keeping them (only ASCII whitespace may fold).",
  },
  {
    id: "KD-02",
    summary:
      "Derived model does not separate text that follows a folded block subtree (block boundary must behave like <br>).",
  },
  {
    id: "KD-03",
    summary:
      "A latin run split by inline markup is counted per text node, so one word becomes two.",
  },
  {
    id: "KD-04",
    summary: "With several <article> elements the outline sees the last one instead of the first.",
  },
  {
    id: "KD-05",
    summary:
      "Truncation stops at code-point boundaries: it can orphan combining marks and cut ZWJ emoji families.",
  },
  {
    id: "KD-08",
    summary:
      "Auth boundary: the daemon token is reused as the session cookie instead of a random 32-byte session secret.",
  },
  {
    id: "KD-09",
    summary: "Under --json a usage failure emits no JSON envelope on stdout.",
  },
  {
    id: "KD-10",
    summary:
      "An empty --html-stdin is not reported as a usage error (and emits no --json envelope).",
  },
];
