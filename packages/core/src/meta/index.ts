// This layer owns: the `hr-meta` submodule facade (reading + types); it does not write back or check that referenced ids exist.

export { readMeta } from "./parse";
export { PENDING_ANNOTATION_STATUSES } from "./constants";
export type { MetaAnnotation } from "./constants";
