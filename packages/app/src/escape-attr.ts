// This layer owns: selector attribute-value escaping (shared by the host implementation in
// `dom.ts` and `widgets/**` — depcruise forbids widgets from depending back on the host layer,
// so this pure function lives in its own file anyone can import).

/** `"` / `\` / `]` in an attribute value must be escaped, otherwise an id could close the selector early. */
export const escapeAttr = (value: string): string =>
  value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("]", "\\]");
