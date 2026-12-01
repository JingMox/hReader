// This layer owns: the layout-constraint submodule's public facade (component spec, layout checks, document-kind skeletons); it carries no implementation.

export { checkLayout, LAYOUT_ISSUE_LIMIT } from "./check";
export { COMPONENT_RULES } from "./components";
export type { ComponentRule } from "./components";
export { DEFAULT_DOC_KIND, DOC_KINDS, isDocKind, KIND_ATTRIBUTE, newDocumentHtml } from "./kinds";
export type { DocKind, NewDocumentInput } from "./kinds";
