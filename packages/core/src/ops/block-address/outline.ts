// This layer: the outline's block-address part — non-managed documents only.
// A managed document's outline contract is frozen byte-identical (`{}`); every other
// document gets its leaf blocks listed in document order, or the script-rendered hint.

import { bodyTextOf } from "../../annotations/body-text";
import { elementsOf } from "../../annotations/meta-insert";
import type { ParsedHtml } from "../../html/constants";
import { classifyDocument } from "../../model/classify";
import { listBlocks } from "./blocks";

/** An outline lists at most this many block addresses — a huge page stays bounded. */
export const BLOCKS_OUTLINE_LIMIT = 2000;

/** Under this many code points of body text a page counts as "no real content". */
const SCRIPT_BODY_TEXT_MIN = 200;

/** Product copy: the hint replacing `blocks` on a script-rendered page (exact wording is pinned by tests). */
const BLOCKS_SCRIPT_HINT = "这个页面的正文由脚本生成，块地址无法指向它；请修改生成它的源文件";

export interface OutlineBlock {
  readonly address: string;
  readonly tag: string;
  readonly textPreview: string;
}

/** Keys are strictly additive: every member is absent unless the document calls for it. */
export interface OutlineBlocks {
  readonly blocks?: readonly OutlineBlock[];
  readonly blocksTruncated?: boolean;
  readonly blocksHint?: string;
}

/**
 * Script-rendered per the product rule: at least one `<script>` element and fewer than
 * `SCRIPT_BODY_TEXT_MIN` code points of trimmed body text — the visible page is produced
 * by script, so no source block can be addressed. `bodyTextOf` skips script subtrees,
 * so the script's own bytes never count as content.
 */
const scriptRenderedOf = (parsed: ParsedHtml): boolean =>
  elementsOf(parsed.root).some((element) => element.tag === "script") &&
  Array.from(bodyTextOf(parsed).trim()).length < SCRIPT_BODY_TEXT_MIN;

/**
 * The additive outline part:
 * - `managed` → `{}`: the frozen contract — no new keys appear;
 * - script-rendered → `{ blocksHint }`: block addresses cannot point at content that
 *   only exists after scripts run, so a hint replaces the list;
 * - otherwise → `{ blocks }` in document order, capped at `BLOCKS_OUTLINE_LIMIT`,
 *   plus `blocksTruncated: true` only when the cap was actually hit.
 */
export const outlineBlocksOf = (parsed: ParsedHtml, html: string): OutlineBlocks => {
  if (classifyDocument(parsed).cls === "managed") return {};
  if (scriptRenderedOf(parsed)) return { blocksHint: BLOCKS_SCRIPT_HINT };
  const listed = listBlocks(html);
  const blocks = listed
    .slice(0, BLOCKS_OUTLINE_LIMIT)
    .map(({ address, tag, textPreview }) => ({ address, tag, textPreview }));
  return listed.length > BLOCKS_OUTLINE_LIMIT ? { blocks, blocksTruncated: true } : { blocks };
};
