// This layer: request-body cap constants, plus uniformly translating zod validation failures into `invalid_request`; doesn't read sockets.

import { z } from "zod";

import { HrError } from "../hr-error";
import { looseString } from "../schema";

export const MAX_BODY_BYTES = 1_048_576;

/** Missing, wrong type and empty string share one accounting: all count as "not given". */
export const requiredString = z.string().min(1);

/** Wrong type is handled as not-given (historical lax accounting). */
export const optionalString = looseString;

export const integer = z.number().int();

const messageOf = (issue: z.ZodIssue): string => {
  const key = String(issue.path.at(-1));
  if (issue.code === "invalid_enum_value") return `未知 ${key}：${String(issue.received)}`;
  if (
    issue.code === "invalid_type" &&
    (issue.expected === "integer" || issue.expected === "number")
  ) {
    return `字段 \`${key}\` 必须是整数`;
  }
  return `缺少字符串字段 \`${key}\``;
};

/** Only the first error is reported: consistent with the historical "throw on first error" accounting of per-field extraction. */
export const parseBody = <Out>(
  schema: z.ZodType<Out, z.ZodTypeDef, unknown>,
  body: unknown,
): Out => {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  throw new HrError("invalid_request", parsed.error.issues.slice(0, 1).map(messageOf).join(""));
};
