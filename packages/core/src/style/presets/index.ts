// This layer: the builtin preset list and lookup by id (TS data modules — no fs at runtime).

import type { StyleSpec } from "../contracts";
import { ATELIER_EDITORIAL } from "./atelier-editorial";
import { DECK_NOIR } from "./deck-noir";
import { EXECUTIVE_BRIEF } from "./executive-brief";
import { FEYNMAN_TECH } from "./feynman-tech";

/** Default style: used when loading without arguments. */
export const DEFAULT_STYLE_ID = "atelier-editorial";

export const BUILTIN_STYLES: readonly StyleSpec[] = [
  ATELIER_EDITORIAL,
  FEYNMAN_TECH,
  EXECUTIVE_BRIEF,
  DECK_NOIR,
];

export const findBuiltinStyle = (id: string): StyleSpec | undefined =>
  BUILTIN_STYLES.find((style) => style.id === id);
