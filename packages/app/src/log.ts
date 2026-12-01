// This layer owns: the diagnostic outlet (the only place `console.error` lands). `no-console`
// is a hard rule, so it appears exactly once, in this file.

declare const globalThis: { readonly console?: { readonly error: (message: string) => void } };

export const errorLogger = (message: string): void => {
  globalThis.console?.error(message);
};
