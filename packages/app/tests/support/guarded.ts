// Shared test helper: feeds "a fake reply of any shape" to the real guard and gets `T` without `as T` (`as` is banned in this repo).
// If the guard rejects, it throws — a wrongly-shaped fake fails on the spot instead of silently returning a fake `T`.

export const guardedOf = <T>(candidate: unknown, guard: (value: unknown) => value is T): T => {
  if (!guard(candidate)) throw new Error("test fake reply does not match the guard");
  return candidate;
};
