// This layer owns: 0-token theme switching — only the text of `<style id="hr-theme">` is
// replaced; the page is untouched and scroll position is kept.
// Pure logic + injection points, so "re-selecting the same theme does not rewrite" and
// "failure keeps the old CSS" can be asserted without a browser.

export type ThemeOutcome =
  | { readonly status: "applied"; readonly id: string }
  | { readonly status: "unchanged"; readonly id: string }
  | { readonly status: "failed"; readonly id: string; readonly message: string };

interface StyleSwitchDeps {
  /** Text of `GET /api/theme/<id>` (must reject on failure). */
  readonly loadCss: (id: string) => Promise<string>;
  /** Writes `<style id="hr-theme">.textContent`; the real implementation comes from `dom.ts`. */
  readonly applyCss: (css: string) => void;
}

export interface StyleSwitch {
  /** Idempotent: when `id === current`, no request is sent and no DOM write happens — `unchanged` right away. */
  readonly select: (id: string, current: string) => Promise<ThemeOutcome>;
}

export const createStyleSwitch = (deps: StyleSwitchDeps): StyleSwitch => {
  let applied = "";

  const select = async (id: string, current: string): Promise<ThemeOutcome> => {
    if (id === current || id === applied) return { status: "unchanged", id };
    try {
      const css = await deps.loadCss(id);
      deps.applyCss(css);
      applied = id;
      return { status: "applied", id };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: "failed", id, message };
    }
  };

  return { select };
};
