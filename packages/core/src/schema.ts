// Zod pieces shared by external inputs (HTTP request bodies, meta, daemon.json, LLM responses).

import { z } from "zod";

/** `JSON.parse` failure returns `undefined`: the caller then hands it to zod for shape checks, so both failures take the same "invalid" path. */
export const parseJson = (text: string): unknown => {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
};

/**
 * The top level must be an object: arrays and null don't count. `custom` rather than `z.record`: the
 * latter copies and silently drops the `__proto__` key, while "an unrecognized key was present" is
 * exactly what the caller wants to report.
 */
export const jsonObject = z.custom<Readonly<Record<string, unknown>>>(
  (value) => typeof value === "object" && value !== null && !Array.isArray(value),
);

export const jsonArray = z.array(z.unknown());

/** Lenient string: a wrong type counts as "not provided" and the caller decides the default; used to read old data tolerantly. */
export const looseString = z.string().optional().catch(undefined);
