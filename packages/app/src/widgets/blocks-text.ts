// This layer owns: block HTML → plain text (the `c` key's whole-block anchor, diff's "after").
// Tags are stripped exactly once, here — so `main.ts` can stay "assembly only".

import type { Host } from "../dom.ts";

export const textOfBlocks = (
  host: Host,
  documentHtml: string | (() => string),
): ((id: string) => string | undefined) => {
  const readHtml = typeof documentHtml === "function" ? documentHtml : () => documentHtml;
  let lastHtml: string | undefined;
  let blocks: ReadonlyMap<string, string> = new Map();
  return (id) => {
    const html = readHtml();
    if (html !== lastHtml) {
      blocks = host.blocks(html);
      lastHtml = html;
    }
    const markup = blocks.get(id);
    return markup === undefined
      ? undefined
      : markup
          .replace(/<[^>]*>/gu, " ")
          .replace(/\s+/gu, " ")
          .trim();
  };
};
