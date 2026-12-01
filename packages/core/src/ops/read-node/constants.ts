// This layer: `readNode`'s constants, selector shapes and result types; doesn't parse selectors, doesn't traverse the tree, doesn't count bytes.

import type { Diagnostic } from "../../html/constants";
import type { PendingAnnotation } from "../outline";

/** Default byte cap: a single read shouldn't hand the entire document to the caller. */
export const DEFAULT_MAX_BYTES = 65536;

/** Hard ceiling: a "single-node read" over 16MB is almost certainly the caller getting the unit wrong. */
export const MAX_BYTES_LIMIT = 16 * 1024 * 1024;

/** Ambiguity messages list at most this many candidate ids: more wouldn't fit on the command line, and couldn't be clicked through anyway. */
export const CANDIDATE_LIMIT = 5;

/** The page shell: never exposed no matter how the selector is written. */
export const SHELL_TAGS: ReadonlySet<string> = new Set(["html", "body", "head"]);

/** Containers holding raw text or template content: copying them out would carry executable bodies — never exposed. */
export const BLOCKED_CONTENT_TAGS: ReadonlySet<string> = new Set(["script", "style", "template"]);

/** Shell anchors: the `hr-meta` script and `hr-theme` style; must be stripped when reading article. */
export const META_ANCHOR_ID = "hr-meta";
export const THEME_ANCHOR_ID = "hr-theme";

/** `#id` and `[data-hr-id="id"]` are the same shape: the two must be verbatim-synonymous. */
export type Selector =
  | { readonly kind: "id"; readonly id: string }
  | { readonly kind: "tag"; readonly tag: string }
  | {
      readonly kind: "child";
      readonly parent: string;
      readonly tag: string;
      readonly index: number;
    };

export interface ReadNodeResult {
  readonly html: string;
  readonly annotations: readonly PendingAnnotation[];
  readonly truncated: boolean;
  readonly diagnostics: readonly Diagnostic[];
}
