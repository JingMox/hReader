// This layer: the minimal DOM surface the serializer and the popup view program
// against. The repo keeps `lib: ES2023` (no DOM lib) and each browser-facing package
// declares the narrow structural shape it needs — satisfied by the page's real DOM,
// by happy-dom in tests, and by the extension's own popup document.

export interface DomAttr {
  readonly name: string;
  readonly value: string;
}

export interface DomAttrList extends Iterable<DomAttr> {
  readonly length: number;
}

export interface DomNodeList extends Iterable<DomNode> {
  readonly length: number;
  readonly [index: number]: DomNode;
}

export interface DomNode {
  readonly nodeType: number;
  readonly nodeValue: string | null;
  readonly childNodes: DomNodeList;
  textContent: string | null;
}

/** A node that can take children — elements and fragments (template content, shadow roots). */
export interface DomParent extends DomNode {
  appendChild(node: DomNode): DomNode;
  insertBefore(node: DomNode, ref: DomNode | null): DomNode;
}

export interface DomElement extends DomNode {
  readonly tagName: string;
  readonly attributes: DomAttrList;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  /** Non-null only for open shadow roots; closed roots are unreachable here. */
  readonly shadowRoot: DomNode | null;
  appendChild(node: DomNode): DomNode;
  insertBefore(node: DomNode, ref: DomNode | null): DomNode;
  removeChild(node: DomNode): DomNode;
  cloneNode(deep: boolean): DomElement;
  readonly outerHTML: string;
}

export interface DomDoctype {
  readonly name: string;
  readonly publicId: string;
  readonly systemId: string;
}

export interface CssRuleLike {
  readonly cssText: string;
}

export interface CssSheetLike {
  readonly cssRules: ArrayLike<CssRuleLike> & Iterable<CssRuleLike>;
}

export interface DomDocument extends DomNode {
  readonly documentElement: DomElement;
  readonly doctype: DomDoctype | null;
  readonly title: string;
  /** The document's own URL — always absolute. */
  readonly URL: string;
  /** The resolution base: `<base href>` already folded in. */
  readonly baseURI: string;
  readonly adoptedStyleSheets: readonly CssSheetLike[] | undefined;
  createElement(tag: string): DomElement;
  createTextNode(text: string): DomNode;
  getElementById(id: string): DomElement | null;
}

/** Read a non-attribute DOM property (form state, sheet, content fragment) without widening the element type. */
export const propOf = (node: DomNode, key: string): unknown => Reflect.get(node, key);

/** Elements only: nodeType 1. */
export const isDomElement = (node: DomNode): node is DomElement => node.nodeType === 1;

export const ELEMENT_NODE = 1;
export const TEXT_NODE = 3;
export const CDATA_NODE = 4;
export const COMMENT_NODE = 8;
export const DOCUMENT_NODE = 9;
export const DOCUMENT_FRAGMENT_NODE = 11;
