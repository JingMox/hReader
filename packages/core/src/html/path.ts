// This layer owns: the single construction convention for locate/diagnostic paths (the raw index in the parent's `children`); it does not match or judge errors.

/** A segment = `tag[rawIndex]`: the index aligns with the parser's `childNodes` (text, comments and doctype take slots too). */
export const pathSegment = (tag: string, index: number): string => `${tag}[${String(index)}]`;

export const joinPath = (parentPath: string, segment: string): string =>
  parentPath === "" ? segment : `${parentPath}>${segment}`;
