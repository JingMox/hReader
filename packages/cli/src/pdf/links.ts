// This layer: fail-closed link-annotation hygiene for every `hr pdf` artifact.
// Chrome stamps each resolved href into the product's `/URI` actions verbatim —
// the minted capability origin, the print sheet's `file://` temp dir, and
// executable schemes all ride the same channel, and no DOM-level rewrite can
// see every shape (SVG anchors, shadow roots, imagemaps). The verdict here is a
// strict allowlist over the artifact alone, applied to `/Subtype /Link` dicts:
// a Link survives only as exactly (a) `/Dest` with no `/A`, or (b) a single
// `/A` action dictionary whose `/S` is exactly `/URI` with an allowlisted
// target or exactly `/GoTo`. A Link with `/AA`, an action carrying `/Next`, an
// annotation-level `/URI`, or any other shape dies; non-Link annotations are
// untouched; and any unresolvable object inside an annotation — not just the
// keys the verdict consults — fails the whole export closed.

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  type PDFObject,
  type PDFPage,
  PDFRef,
  PDFString,
} from "pdf-lib";

import { HrError } from "@hreader/core";

import { firstErrorLineOf, messageOf } from "../errors";

const ANNOTS = PDFName.of("Annots");
const SUBTYPE = PDFName.of("Subtype");
const ACTION = PDFName.of("A");
const ADDITIONAL_ACTIONS = PDFName.of("AA");
const NEXT = PDFName.of("Next");
const DEST = PDFName.of("Dest");
const KIND = PDFName.of("S");
const URI = PDFName.of("URI");

/** The minted origin every export serves from — `.invalid` is RFC-2606 reserved, and an export URL is dead everywhere else anyway. */
const EXPORT_HOST = "hreader-export.invalid";

const KEEP_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/** Deepest level of an annotation's object graph the resolvability walk descends — a kept annotation can only reach out through the keys the verdict already consults, so the bound is armor against unbounded graphs, not logic. */
const RESOLVABLE_DEPTH = 4;

/** Follow one level of indirection: producers emit values both inline and by reference. A dangling reference resolves to undefined — callers decide whether that is a drop verdict or a hard failure. */
const resolveOf = (document: PDFDocument, value: PDFObject | undefined): PDFObject | undefined =>
  value instanceof PDFRef ? document.context.lookup(value) : value;

/**
 * Every reference reachable from the annotation's dict must resolve. The walk
 * descends into nested dicts and arrays (depth-bounded, cycle-guarded), so an
 * attacker cannot hide an unvetted object behind /AA, /Next, an appearance
 * entry, or any key the keep-verdict never reads — anything unresolvable is a
 * hard failure, not a quiet keep. A reference may itself name a reference: the
 * chain is followed hop by hop, and a chain that folds back onto its own links
 * is an object no hop can ever reach — a hard failure, not a stack overflow.
 */
const assertResolvableOf = (document: PDFDocument, dict: PDFDict): void => {
  const seen = new Set<PDFObject>();
  const visit = (value: PDFObject, depth: number): void => {
    let current: PDFObject = value;
    // The hop set is per walk entry: the same reference shared under two keys is
    // legal and resolves twice, but a link revisited inside its own chain is a
    // cycle — that reference can never produce a vettable object.
    const chain = new Set<PDFObject>();
    while (current instanceof PDFRef) {
      if (chain.has(current)) {
        // Stryker disable next-line StringLiteral: the diagnostic text is not part of the contract — the same throw becomes the same render_empty.
        throw new Error(`cyclic reference ${current.toString()} inside an annotation`);
      }
      chain.add(current);
      const resolved = document.context.lookup(current);
      if (resolved === undefined) {
        // Stryker disable next-line StringLiteral: the diagnostic text is not part of the contract — the same throw becomes the same render_empty.
        throw new Error(`unresolvable object ${current.toString()} inside an annotation`);
      }
      current = resolved;
    }
    if (depth <= 0) return;
    // Stryker disable next-line ConditionalExpression: the disable has to name both arms of one line. `false` removes the visit-once short-circuit — the depth bound still terminates the walk and re-entered containers re-resolve the same references to identical verdicts, so the arm is equivalent. `true` never descends into a container — the dangling-reference tests kill it — but a next-line mutator list cannot split the two arms of one expression.
    if (seen.has(current)) return;
    if (current instanceof PDFDict) {
      // Stryker disable next-line CallExpression: the seen set only short-circuits cycles — the depth bound alone still terminates the walk and every reference is still resolved-or-thrown.
      seen.add(current);
      for (const [, entry] of current.entries()) visit(entry, depth - 1);
      return;
    }
    if (current instanceof PDFArray) {
      // Stryker disable next-line CallExpression: the seen set only short-circuits cycles — the depth bound alone still terminates the walk and every reference is still resolved-or-thrown.
      seen.add(current);
      for (const entry of current.asArray()) visit(entry, depth - 1);
    }
  };
  for (const [, entry] of dict.entries()) visit(entry, RESOLVABLE_DEPTH);
};

/** A page's `/Annots`: absent means skip, but present-but-wrong or dangling fails the export — an unreadable array is an unvetted one. */
const annotsArrayOf = (document: PDFDocument, page: PDFPage): PDFArray | undefined => {
  const value = page.node.get(ANNOTS);
  if (value === undefined) return undefined;
  const resolved = resolveOf(document, value);
  // Stryker disable next-line ConditionalExpression,StringLiteral,CallExpression: an unresolved value fails the adjacent instanceof check a line later — the same throw, the same render_empty.
  if (resolved === undefined) throw new Error("page /Annots is unresolvable");
  // Stryker disable next-line ConditionalExpression,StringLiteral,CallExpression: a non-array return crashes the caller's `.asArray()` a line later — the same render_empty.
  if (!(resolved instanceof PDFArray)) throw new Error("page /Annots is not an array");
  return resolved;
};

/** One `/Annots` entry: only a resolvable dictionary may proceed to a verdict — a scalar, an invalid object, or a dangling reference fails closed. */
const annotDictOf = (document: PDFDocument, entry: PDFObject): PDFDict => {
  const resolved = resolveOf(document, entry);
  // Stryker disable next-line ConditionalExpression,StringLiteral,CallExpression: an unresolved entry fails the adjacent instanceof check a line later — the same throw, the same render_empty.
  if (resolved === undefined) throw new Error("unresolvable annotation entry");
  // Stryker disable next-line ConditionalExpression,StringLiteral,CallExpression: a non-dictionary return crashes the walk's `.entries()` a line later — the same render_empty.
  if (!(resolved instanceof PDFDict)) throw new Error("annotation entry is not a dictionary");
  return resolved;
};

const dictOf = (document: PDFDocument, value: PDFObject | undefined): PDFDict | undefined => {
  const resolved = resolveOf(document, value);
  return resolved instanceof PDFDict ? resolved : undefined;
};

const nameOf = (document: PDFDocument, entries: PDFDict, key: PDFName): string | undefined => {
  const resolved = resolveOf(document, entries.get(key));
  return resolved instanceof PDFName ? resolved.asString() : undefined;
};

/** `/URI` values arrive as literal strings, hex strings, or indirectly — anything else is not a URI we can vouch for. */
const uriTextOf = (document: PDFDocument, action: PDFDict): string | undefined => {
  const resolved = resolveOf(document, action.get(URI));
  return resolved instanceof PDFString || resolved instanceof PDFHexString
    ? resolved.decodeText()
    : undefined;
};

/**
 * WHATWG URL parsing is the oracle: it trims leading control characters and
 * lowercases scheme and host, so ` FILE:`, `JavaScript:` and
 * `HREADER-EXPORT.INVALID` cannot slip past on casing or padding — and a
 * malformed or schemeless string throws, which is a drop verdict.
 */
const keepsUriOf = (text: string): boolean => {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (!KEEP_SCHEMES.has(url.protocol)) return false;
  // A single trailing dot is the same host's FQDN spelling — the URL parser
  // keeps it verbatim, so the export-host check must fold it back.
  const host = url.hostname.toLowerCase();
  return host !== EXPORT_HOST && host !== `${EXPORT_HOST}.`;
};

/**
 * One `/Link` annotation's verdict — the strict allowlist. The annotation dies
 * outright when it carries `/AA` (any trigger is executable) or its own `/URI`
 * key (an unmediated action target). Otherwise exactly two shapes keep: `/Dest`
 * with no `/A`, or `/A` as one action dictionary — never an array, never a
 * non-dictionary — with no `/Next` chain, whose `/S` is exactly `/URI` naming
 * an allowlisted target, or exactly `/GoTo`. Name comparisons stay
 * slash-prefixed and case-sensitive: `/uri` is not `/URI`.
 */
const keepsLinkOf = (document: PDFDocument, annot: PDFDict): boolean => {
  if (annot.get(ADDITIONAL_ACTIONS) !== undefined) return false;
  if (annot.get(URI) !== undefined) return false;
  const actionValue = annot.get(ACTION);
  if (actionValue === undefined) return annot.get(DEST) !== undefined;
  const action = dictOf(document, actionValue);
  if (action === undefined) return false;
  if (action.get(NEXT) !== undefined) return false;
  const kind = nameOf(document, action, KIND);
  if (kind === "/URI") {
    const text = uriTextOf(document, action);
    // Stryker disable next-line ConditionalExpression: keepsUriOf catches the URL-parse throw on a non-string and returns false — the guard only skips the exception path, the drop verdict is identical.
    return text !== undefined && keepsUriOf(text);
  }
  return kind === "/GoTo";
};

/**
 * Drops unvetted `/Link` annotations in place and returns the artifact bytes.
 * With nothing to remove the input buffer comes back untouched — not
 * re-serialized — so a clean managed export stays byte-identical. Any parse,
 * resolution, or shape failure throws `render_empty`: the command must never
 * write bytes the sanitizer could not vouch for.
 */
export const sanitizePdfLinks = async (bytes: Uint8Array): Promise<Uint8Array> => {
  try {
    const document = await PDFDocument.load(bytes, { throwOnInvalidObject: true });
    let removed = 0;
    for (const page of document.getPages()) {
      const annots = annotsArrayOf(document, page);
      if (annots === undefined) continue;
      const kept: PDFObject[] = [];
      for (const entry of annots.asArray()) {
        const annot = annotDictOf(document, entry);
        assertResolvableOf(document, annot);
        const isLink = nameOf(document, annot, SUBTYPE) === "/Link";
        if (isLink && !keepsLinkOf(document, annot)) {
          // Stryker disable next-line AssignmentOperator: `removed` is only a `=== 0` flag — decrementing takes the identical save path.
          removed += 1;
          continue;
        }
        kept.push(entry);
      }
      // Pages whose /Annots is rewritten to identical contents are harmless:
      // the kept array holds the same entries, and with zero drops the original
      // bytes are returned before save() anyway — so no length check is needed.
      page.node.set(ANNOTS, document.context.obj(kept));
    }
    if (removed === 0) return bytes;
    return await document.save();
  } catch (error: unknown) {
    // Stryker disable next-line StringLiteral,ObjectLiteral: message text and the cause wrapper are diagnostics — the render_empty code is the contract.
    throw new HrError("render_empty", `PDF 结构解析不出：${firstErrorLineOf(messageOf(error))}`, {
      cause: error,
    });
  }
};
