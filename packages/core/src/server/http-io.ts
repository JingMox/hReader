// This layer: HTTP protocol read/write details (response writing / request-body reading / auth & CSRF judgment); no business calls.

import type { IncomingMessage, ServerResponse } from "node:http";
import { extname } from "node:path";

import { HrError, type HrErrorCode } from "../hr-error";
import { decodeUtf8, encodeUtf8 } from "../io/bytes";
import { PATH_HIDDEN } from "../io/path-display";
import { jsonObject, parseJson } from "../schema";
import { cutAtCodePoint } from "../text/truncate";
import { COOKIE_NAME, CSRF_HEADER, cookieOf, csrfAllowed, tokenMatches } from "./auth";
import { MAX_BODY_BYTES } from "./body";
import type { Reply } from "./contracts";
import type { Route } from "./routes";
import { isServerCode, statusOf } from "./status";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
} as const;

/** Protocol-level errors: need precise status codes (413/501), while `HrError`'s code set is frozen with one status per code. */
export class HttpFault extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpFault";
    this.status = status;
  }
}

const FIXED_MESSAGES: Partial<Record<HrErrorCode, string>> = {
  io_failure: "服务端暂时不可用",
  style_io_failure: "服务端暂时不可用",
  invalid_utf8: "文件不是合法的 UTF-8",
};

/** Response bodies carry only "humans shouldn't see internal paths" copy: absolute paths and JSON source fragments are scrubbed, details go only to `--debug`'s stderr.
 * @internal the thumb route's render-error translation reuses this same exit; not part of the public export surface. */
export const publicMessageOf = (text: string): string => {
  const withoutPaths = text.replace(/\/(?:[\w.@%+-]+\/+)+[\w.@%+-]*/gu, PATH_HIDDEN);
  const withoutSource = withoutPaths.replace(/["'`][^"'"'`]{40,}["'`]/gu, "[内容已隐藏]");
  return withoutSource.length > 200 ? `${cutAtCodePoint(withoutSource, 200)}…` : withoutSource;
};

export const sendResult = (res: ServerResponse, reply: Reply): void => {
  const body = typeof reply.body === "string" ? encodeUtf8(reply.body) : reply.body;
  res.writeHead(reply.status, { ...reply.headers, "content-length": String(body.length) });
  res.end(body);
};

export const errorReply = (error: unknown): Reply => {
  if (error instanceof HttpFault) {
    return {
      status: error.status,
      headers: JSON_HEADERS,
      body: JSON.stringify({ code: "invalid_request", message: publicMessageOf(error.message) }),
    };
  }
  if (error instanceof HrError && isServerCode(error.code)) {
    const fixed = FIXED_MESSAGES[error.code];
    return {
      status: statusOf(error.code),
      headers: JSON_HEADERS,
      body: JSON.stringify({ code: error.code, message: fixed ?? publicMessageOf(error.message) }),
    };
  }
  return {
    status: 500,
    headers: JSON_HEADERS,
    body: JSON.stringify({ code: "io_failure", message: "服务端内部错误" }),
  };
};

export const jsonOf = (status: number, value: unknown): Reply => ({
  status,
  headers: JSON_HEADERS,
  body: JSON.stringify(value),
});

export const methodNotAllowed = (allowed: readonly string[]): Reply => ({
  status: 405,
  headers: { ...JSON_HEADERS, allow: allowed.join(", ") },
  body: JSON.stringify({ code: "invalid_request", message: `只接受 ${allowed.join(", ")}` }),
});

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

export const contentTypeOf = (path: string): string =>
  CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

/**
 * The app page only allows same-origin scripts and stylesheets: `/assets/main.js` and
 * `/assets/styles.css` are both `'self'` (inline style only mounts `#hr-theme` for the theme).
 * `frame-src 'self'` serves the foreign-document sandboxed iframe (`/s/<docId>`): in-frame isolation is
 * guaranteed by the iframe's `sandbox` attribute plus the CSP `sandbox` directive on `/s/` responses —
 * this merely allows embedding a same-origin address.
 */
export const APP_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-src 'self'";

const MAX_ASSET_PATH = 512;
/** Single-segment filename cap (255 on most filesystems): handing a longer segment to the kernel only earns `ENAMETOOLONG`. */
const MAX_SEGMENT_NAME = 255;

/** The decoded whitelist for `/assets/<path>`: empty segments, `.`, `..`, backslashes, NUL, overlong — all refused. */
export const assetSegmentsOf = (rawPath: string): readonly string[] | undefined => {
  if (rawPath.length === 0 || rawPath.length > MAX_ASSET_PATH) return undefined;
  if (rawPath.includes("\0") || rawPath.includes("\\") || rawPath.startsWith("/")) return undefined;
  const segments = rawPath.split("/");
  const bad = segments.some(
    (part) => part === "" || part === "." || part === ".." || part.length > MAX_SEGMENT_NAME,
  );
  return bad ? undefined : segments;
};

export const headerOf = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
};

/** Listening on `data` rather than `for await`: `IncomingMessage` is an `any` stream; event-callback args get `Buffer` typing. */
const chunksOf = (req: IncomingMessage, timeoutMs: number): Promise<readonly Uint8Array[]> =>
  new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      reject(new HttpFault(408, "请求体读取超时"));
    }, timeoutMs);
    timer.unref();
    const settle = (action: () => void): void => {
      clearTimeout(timer);
      action();
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpFault(413, `请求体超过 ${String(MAX_BODY_BYTES)} 字节`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      settle(() => {
        resolve(chunks);
      });
    });
    req.on("aborted", () => {
      settle(() => {
        reject(new HttpFault(408, "连接在请求体读完前断开"));
      });
    });
    req.on("error", (error: Error) => {
      settle(() => {
        reject(error);
      });
    });
  });

const bodyTextOf = async (req: IncomingMessage, timeoutMs: number): Promise<string> => {
  const chunks = await chunksOf(req, timeoutMs);
  const size = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const bytes of chunks) {
    joined.set(bytes, offset);
    offset += bytes.length;
  }
  try {
    return decodeUtf8(joined, "请求体");
  } catch {
    // `invalid_utf8` is the code for document files (500): bad bytes in a request body are the client's fault — go 400.
    throw new HrError("invalid_request", "请求体不是合法 UTF-8");
  }
};

export const bodyRecordOf = async (
  req: IncomingMessage,
  timeoutMs = 10_000,
): Promise<Readonly<Record<string, unknown>>> => {
  const parsed = jsonObject.safeParse(parseJson(await bodyTextOf(req, timeoutMs)));
  if (!parsed.success) throw new HrError("invalid_request", "请求体必须是 JSON 对象");
  return parsed.data;
};

interface AuthOutcome {
  readonly denied?: Reply;
  /** `Location`'s relative path: a first visit carrying `?t=` 302s to the same path without the token. */
  readonly redirect?: string;
}

const unauthorized: AuthOutcome = { denied: jsonOf(401, { code: "unauthorized" }) };

export const authOf = (
  route: Route,
  req: IncomingMessage,
  url: URL,
  token: string,
): AuthOutcome => {
  if (route.auth === "none") return {};
  // `/f/` only trusts the cap in the URL (the dispatch layer looks it up in the capability book); a cookie is neither required nor accepted.
  if (route.auth === "capability") return {};
  const cookieOk = tokenMatches(cookieOf(headerOf(req, "cookie"), COOKIE_NAME), token);
  if (route.auth === "token") {
    // Both parameter names are accepted: `?t=` is the desktop shell and old-link shape, `?token=` is what `hr serve` prints.
    const query = url.searchParams.get("t") ?? url.searchParams.get("token");
    if (query !== null && tokenMatches(query, token)) return { redirect: url.pathname };
    return cookieOk ? {} : unauthorized;
  }
  if (!cookieOk) return unauthorized;
  if (route.auth === "cookie+csrf" && !csrfAllowed(headerOf(req, CSRF_HEADER))) {
    return { denied: jsonOf(403, { code: "forbidden_origin" }) };
  }
  return {};
};
