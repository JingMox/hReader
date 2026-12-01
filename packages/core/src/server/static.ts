// This layer: static responses for build artifacts and theme CSS (path whitelist + cache/CSP headers); doesn't parse request bodies, doesn't dispatch routes.

import { join } from "node:path";

import { HrError } from "../hr-error";
import { ARTICLE_TAG, type HtmlElementNode, type HtmlNode } from "../html/constants";
import { parseHtml } from "../html/parse";
import { serializeHtml } from "../html/serialize";
import { decodeUtf8 } from "../io/bytes";
import { isMissing } from "../io/errors";
import {
  builtinThemeDir,
  existsOf,
  listDirsOrEmpty,
  THEME_FILE,
  userStylesRoot,
  userThemePath,
} from "../style/resource";
import { loadThemeCss } from "../style/theme";
import type { Reply } from "./contracts";
import { documentReply, type HandlerContext } from "./handlers";
import { APP_CSP, assetSegmentsOf, contentTypeOf } from "./http-io";

const SECURITY = { "x-content-type-options": "nosniff" } as const;

/** Default theme name when unbuilt (the server is the sole authority — clients mustn't hardcode). */
const DEFAULT_THEME = "atelier-editorial";

/** `ENAMETOOLONG`/`EINVAL` is "illegal name", not a service failure: handled as 404. */
const BAD_NAME = new Set(["ENAMETOOLONG", "EINVAL"]);

const codeOf = (error: unknown): unknown => Reflect.get(Object(error), "code");

const jsonReply = (status: number, value: unknown): Reply => ({
  status,
  headers: { "content-type": "application/json; charset=utf-8", ...SECURITY },
  body: JSON.stringify(value),
});

const STATIC_HEADERS = {
  ...SECURITY,
  "cache-control": "no-store",
} as const;

const notFound = (message: string): Reply => jsonReply(404, { code: "not_found", message });

const escapeHtml = (value: string): string =>
  value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");

/** An unreadable static file is 404 (missing) or 500 (real failure): no absolute paths in responses. */
const fileOf = async (ctx: HandlerContext, path: string): Promise<Uint8Array | undefined> => {
  try {
    return await ctx.deps.fs.readFile(path);
  } catch (error: unknown) {
    const code = codeOf(error);
    if (isMissing(error) || (typeof code === "string" && BAD_NAME.has(code))) return undefined;
    throw new HrError("io_failure", "读取静态资源失败", { cause: error });
  }
};

/**
 * Response headers for the unbuilt homepage: **not** `APP_CSP` (`script-src 'self'`). The homepage
 * server-renders the document's raw-text and needs no script at all; aligned with the `/s/<docId>`
 * document page's tightened accounting (`default-src 'none'` + `no-referrer`), pressing the injectable
 * surface to a minimum (`style-src 'unsafe-inline'` only backs inline styles).
 */
const HOME_FALLBACK_HEADERS = {
  ...STATIC_HEADERS,
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  "referrer-policy": "no-referrer",
} as const;

/**
 * Minimal homepage when the frontend isn't built: **deliberately 200, not 503**.
 * The "cookie'd visit to `/` gets 200 + docId links" contract is frozen (`wire-http.test.ts`), and local
 * `hr serve` is often `curl`'d as a self-check; a missing build is "developer didn't run build", not a
 * service failure. `body` is the server-rendered content (see `homeBodyOf`): the homepage mustn't be a
 * shell that re-fetches via JS.
 */
const fallbackHome = (docId: string, body: string): Reply => ({
  status: 200,
  headers: HOME_FALLBACK_HEADERS,
  body: `<!doctype html><meta charset="utf-8"><title>hReader</title><h1>hReader</h1><p>当前文档：<a href="/s/${encodeURIComponent(docId)}">${escapeHtml(docId)}</a></p>${body}<p><a href="/healthz">healthz</a></p>`,
});

/** `GET /`'s 401 page: one human-readable sentence on how to open it, not a dumped JSON. */
export const homeUnauthorizedReply = (): Reply => ({
  status: 401,
  headers: HOME_FALLBACK_HEADERS,
  body: `<!doctype html><meta charset="utf-8"><title>hReader</title><h1>hReader</h1><p>这个地址需要访问凭据：请用 <code>hr serve</code> 打印的地址打开（形如 <code>http://127.0.0.1:&lt;port&gt;/?token=…</code>）。</p>`,
});

const childNodesOf = (node: HtmlNode): readonly HtmlNode[] =>
  node.kind === "document" || node.kind === "element" ? node.children : [];

const articleIn = (node: HtmlNode): HtmlElementNode | undefined => {
  if (node.kind === "element" && node.tag === ARTICLE_TAG) return node;
  for (const child of childNodesOf(node)) {
    const found = articleIn(child);
    if (found !== undefined) return found;
  }
  return undefined;
};

/**
 * The homepage shell's content: take the document's `<article>` subtree directly (same readable content
 * as `/s/<docId>`, no JS). When the document can't be read or has no `<article>`, return empty string
 * rather than 5xx: the homepage is `hr serve`'s self-check entry, and neither "build missing" nor
 * "document gone" should turn `GET /` into an error page (frozen 200 contract).
 */
const homeBodyOf = async (ctx: HandlerContext, docId: string): Promise<string> => {
  try {
    const doc = await documentReply(ctx, docId);
    const article = articleIn(parseHtml(decodeUtf8(doc.bytes, docId)).root);
    if (article === undefined) return "";
    return serializeHtml({
      root: { kind: "document", children: [article] },
      diagnostics: [],
    });
  } catch {
    return "";
  }
};

/**
 * `GET /`:
 * - unbuilt → 200 minimal homepage + server-rendered content (frozen contract, see `fallbackHome`);
 * - built (`appDir` non-empty) without `?doc=` → **302** to `/?doc=<docId>` (no HTML injection);
 * - with `?doc=` → return `index.html`.
 */
export const indexReply = async (
  ctx: HandlerContext,
  docId: string,
  hasDocQuery = true,
): Promise<Reply> => {
  if (ctx.appDir === "") return fallbackHome(docId, await homeBodyOf(ctx, docId));
  if (!hasDocQuery) {
    return {
      status: 302,
      headers: { location: `/?doc=${encodeURIComponent(docId)}`, "cache-control": "no-store" },
      body: "",
    };
  }
  const bytes = await fileOf(ctx, join(ctx.appDir, "index.html"));
  if (bytes === undefined) return notFound("应用未构建：缺少 index.html");
  return {
    status: 200,
    headers: {
      ...STATIC_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": APP_CSP,
    },
    body: bytes,
  };
};

/** Out-of-bounds is uniformly 404 (doesn't reveal "something's there"); unknown files likewise 404.
 *  `appDir === ""` (unbuilt) refuses first: `join("", "assets", …)` would land at `<cwd>/assets` and serve a local same-named file. */
export const assetReply = async (ctx: HandlerContext, rawPath: string): Promise<Reply> => {
  if (ctx.appDir === "") return notFound("应用未构建");
  const segments = assetSegmentsOf(rawPath);
  if (segments === undefined) return notFound("资源路径不合法");
  const path = join(ctx.appDir, "assets", ...segments);
  const bytes = await fileOf(ctx, path);
  if (bytes === undefined) return notFound("资源不存在");
  return {
    status: 200,
    headers: { ...STATIC_HEADERS, "content-type": contentTypeOf(path) },
    body: bytes,
  };
};

/** Builtin + user theme list: clients no longer hardcode theme names. */
export const themesReply = async (ctx: HandlerContext): Promise<Reply> => {
  const deps = ctx.styleDeps;
  const builtin = await listDirsOrEmpty(deps.stylesRoot, deps);
  const users = await listDirsOrEmpty(userStylesRoot(deps), deps);
  const ids: string[] = [];
  for (const id of [...builtin, ...users]) {
    if (ids.includes(id)) continue;
    // The two sides differ in shape: `builtinThemeDir` is a directory, `userThemePath` is already a file — unify into "the file to probe".
    const path = builtin.includes(id)
      ? join(builtinThemeDir(id, deps), THEME_FILE)
      : userThemePath(id, deps);
    if (await existsOf(path, deps)) ids.push(id);
  }
  return jsonReply(200, {
    themes: ids.length === 0 ? [DEFAULT_THEME] : ids,
    default: DEFAULT_THEME,
  });
};

/** Theme CSS is read only from builtin/user theme directories; an unknown id lets `unknown_style` bubble into 404. */
export const themeReply = async (ctx: HandlerContext, styleId: string): Promise<Reply> => {
  const css = await loadThemeCss(styleId, ctx.styleDeps);
  return {
    status: 200,
    headers: { ...STATIC_HEADERS, "content-type": "text/css; charset=utf-8" },
    body: css,
  };
};
