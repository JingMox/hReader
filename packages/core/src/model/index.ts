// This layer owns: the model submodule's facade (derive + validate + model types); it does no HTML parsing and touches no IO.

export { classifyDocument } from "./classify";
export { toDocumentModel } from "./derive";
export { loadDocument } from "./load";
export { validateDocument } from "./validate";
export type { Classification, DocClass } from "./classify";
export type { DocumentModel } from "./constants";
export type { DocumentLoad } from "./load";
