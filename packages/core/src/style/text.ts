// This layer: readable text for any thrown value (unknown types fall back to strings); no business rules.

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
