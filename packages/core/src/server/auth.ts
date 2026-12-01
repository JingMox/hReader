// This layer: anti-DNS-rebinding/CSRF and pure token/cookie judgments (Host/Origin/CSRF/cookie parsing); doesn't read the request.

import { timingSafeEqual } from "node:crypto";

import { encodeUtf8 } from "../io/bytes";

export const COOKIE_NAME = "hr";

export const CSRF_HEADER = "x-hr-csrf";

const loopbackHosts = (port: number): readonly string[] => [
  `127.0.0.1:${String(port)}`,
  `localhost:${String(port)}`,
];

/**
 * Verbatim comparison, no `split(":")` guessing: Host must **exactly** equal one entry of the allowed set
 * (incl. port), so `localhost` (no port), `127.0.0.1` (no port), `a.127.0.0.1:6379` are all refused.
 * The allowed set defaults to the two loopback spellings; `--allow-host` replaces it wholesale.
 */
export const hostAllowed = (
  host: string | undefined,
  port: number,
  allowHosts?: readonly string[],
): boolean => {
  if (host === undefined) return false;
  const allowed =
    allowHosts === undefined || allowHosts.length === 0 ? loopbackHosts(port) : allowHosts;
  return allowed.includes(host.trim().toLowerCase());
};

export const defaultHostsOf = (port: number): readonly string[] => loopbackHosts(port);

/** Requests without `Origin` pass (`curl`, same-origin navigations); with one it must be an allowed origin.
 *  `allowHosts` shares its source with Host validation: letting a Host through with `--allow-host` while 403-ing its same-origin Origin is inconsistent. */
export const originAllowed = (
  origin: string | undefined,
  port: number,
  allowHosts?: readonly string[],
): boolean => {
  if (origin === undefined) return true;
  const lowered = origin.trim().toLowerCase();
  if (allowHosts === undefined || allowHosts.length === 0) {
    // Loopback's only legal form is http: an Origin of https://127.0.0.1 can't come from this service.
    return loopbackHosts(port).some((host) => `http://${host}` === lowered);
  }
  // A custom host may sit behind a TLS-terminating proxy: origins the operator names as trusted are accepted in both http and https.
  return allowHosts.some((host) => `http://${host}` === lowered || `https://${host}` === lowered);
};

/** The first `hr=` value in the `Cookie` header; a same-named second doesn't override (the server only issues one). */
export const cookieOf = (header: string | undefined, name: string): string | undefined => {
  if (header === undefined) return undefined;
  const prefix = `${name}=`;
  for (const part of header.split(";")) {
    const item = part.trim();
    if (item.startsWith(prefix)) return item.slice(prefix.length);
  }
  return undefined;
};

/**
 * Constant-time comparison: even differing lengths go through one `timingSafeEqual`, otherwise "is the
 * length right" leaks via timing; on length mismatch it compares against itself (returning true
 * invariably) and the branch below decides the result.
 */
export const tokenMatches = (given: string | undefined, expected: string): boolean => {
  if (given === undefined) return false;
  const left = encodeUtf8(given);
  const right = encodeUtf8(expected);
  if (left.length !== right.length) {
    timingSafeEqual(right, right);
    return false;
  }
  return timingSafeEqual(left, right);
};

/** A custom header carrying a fixed value suffices: cross-site "simple requests" can't set custom headers — the value itself isn't a secret. */
export const csrfAllowed = (value: string | undefined): boolean => value === "1";
