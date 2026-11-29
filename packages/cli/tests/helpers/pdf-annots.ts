// This layer walks `/Link` annotations out of PDF bytes with pdf-lib (**test-only**, never enters `src`).
// It lives under packages/cli/tests/ rather than tests/chrome/ because pdf-lib is a @hreader/cli
// dependency: files at the repository root cannot resolve it.
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString } from "pdf-lib";

export interface LinkAnnots {
  /** Text of every `/URI` action across all `/Link` annotations. */
  readonly uris: string[];
  /** Name of every `/Dest` reference (internal links). */
  readonly dests: string[];
}

/** pdf-lib walk: every page's /Annots -> /Subtype /Link -> /A /URI and /Dest. */
export const linkAnnotsOf = async (pdf: Uint8Array): Promise<LinkAnnots> => {
  const document = await PDFDocument.load(pdf);
  const uris: string[] = [];
  const dests: string[] = [];
  for (const page of document.getPages()) {
    const annots = page.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
    if (annots === undefined) continue;
    for (const entry of annots.asArray()) {
      const annot = entry instanceof PDFRef ? document.context.lookup(entry) : entry;
      if (!(annot instanceof PDFDict)) continue;
      if (annot.get(PDFName.of("Subtype"))?.toString() !== "/Link") continue;
      const dest = annot.get(PDFName.of("Dest"));
      if (dest !== undefined) dests.push(dest.toString());
      const action = annot.get(PDFName.of("A"));
      const act = action instanceof PDFRef ? document.context.lookup(action) : action;
      if (!(act instanceof PDFDict)) continue;
      const uri = act.get(PDFName.of("URI"));
      if (uri instanceof PDFString || uri instanceof PDFHexString) {
        uris.push(uri.decodeText());
      }
    }
  }
  return { uris, dests };
};
