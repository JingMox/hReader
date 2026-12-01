// This layer owns: the HTML submodule's public facade (parse/serialize/inject + tree and diagnostic types); no validation, no IO.

export { hasArticle } from "./article";
export { injectNodeIds } from "./inject";
export type { InjectedNodeIds } from "./inject";
export { parseHtml } from "./parse";
export {
  attributeOf,
  hasExecutableContent,
  hasExternalResource,
  isCountedImage,
  isDroppedNode,
  sanitizedAttributesOf,
} from "./sanitize";
export type { SanitizePreset } from "./sanitize";
export { serializeHtml } from "./serialize";
export type {
  Diagnostic,
  DiagnosticCode,
  HtmlElementNode,
  HtmlNode,
  ParsedHtml,
} from "./constants";
