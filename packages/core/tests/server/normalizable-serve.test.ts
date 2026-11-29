// This layer pins the `/f/` serve of a normalizable document (one `<article>`
// without valid ids): the reader shows it through the same sandboxed iframe
// shell a foreign doc gets, so the page must carry the foreign "scripts off,
// network off" CSP row (never `allow-same-origin`) and the same
// prefetch-link strip. Managed documents stay byte-identical; the permission
// store and the annotate token book are never consulted for normalizable.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { EffectivePermissions } from "../../src/io/permissions";
import { foreignCspOf } from "../../src/server/handlers";
import { cookieOf, defaultSeed, docPageOf, httpCall, jsonBodyOf, withServer } from "./harness";
import { withPost } from "./wire";

const PAGE_DOC = "page/index.html";

/** One `<article>` without ids → normalizable; prefetch links exercise the strip. */
const NORMALIZABLE_DOC = [
  "<!doctype html><html><head>",
  '<link rel="dns-prefetch" href="//tracker.example">',
  '<link rel="preconnect" href="https://cdn.example">',
  '<link rel="prefetch" href="assets/big.bin">',
  '<link rel="prerender" href="https://evil.example/next">',
  '<link rel="modulepreload" href="assets/mod.js">',
  '<link rel="stylesheet" href="assets/s.css">',
  '<link rel="canonical" href="https://author.example/original">',
  "</head><body>",
  '<article><h1>title</h1><p>body</p><img src="assets/a.png"></article>',
  "</body></html>",
].join("\n");

/** Same prefetch links on a managed doc: its body must come back untouched. */
const MANAGED_PREFETCH_DOC = [
  "<!doctype html><html><head>",
  '<link rel="dns-prefetch" href="//tracker.example">',
  '<link rel="preconnect" href="https://cdn.example">',
  "</head><body>",
  '<article data-hr-id="hr-a"><h2 data-hr-id="hr-b">title</h2></article>',
  "</body></html>",
].join("\n");

const FOREIGN_DOC =
  '<!doctype html><html><body><div class="app"><script>alert(1)</script>foreign</div></body></html>';

const MANAGED_CSP = "default-src 'none'; style-src 'unsafe-inline'";

const DENIED: EffectivePermissions = {
  scripts: false,
  network: false,
  scriptsSource: "doc",
  networkSource: "doc",
};

/** The literal pin of the matrix row: foreignCspOf equality is checked on top. */
const FOREIGN_OFF_CSP =
  "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; font-src 'self'; media-src 'self'; " +
  "frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox";

const seed = (workspace: string): void => {
  defaultSeed(workspace);
  mkdirSync(join(workspace, "page"), { recursive: true });
  writeFileSync(join(workspace, "page", "index.html"), NORMALIZABLE_DOC, "utf8");
  writeFileSync(join(workspace, "managed-prefetch.html"), MANAGED_PREFETCH_DOC, "utf8");
  writeFileSync(join(workspace, "foreign.html"), FOREIGN_DOC, "utf8");
};

/**
 * The hostile store: a path-keyed grant plus global allow modes. A serve that
 * consulted the permission store would flip to the on/on CSP row.
 */
const grantedSeed = (workspace: string): void => {
  seed(workspace);
  mkdirSync(join(workspace, ".hreader"), { recursive: true });
  writeFileSync(
    join(workspace, ".hreader", "trust.json"),
    JSON.stringify({ "page/index.html": { scripts: true, network: true } }),
    "utf8",
  );
};

describe("/f/ serve · normalizable document", () => {
  it("should answer 200 with the foreign off/off CSP row when the doc is normalizable", async () => {
    await withServer(async (ctx) => {
      const res = await docPageOf(ctx.port, ctx.token, PAGE_DOC);

      expect(res.status).toBe(200);
      const csp = String(res.headers["content-security-policy"] ?? "");
      expect(csp).toBe(FOREIGN_OFF_CSP);
      expect(csp).toBe(foreignCspOf(DENIED));
      expect(csp).toContain("sandbox");
      expect(csp).toContain("script-src 'none'");
      expect(csp).not.toContain("allow-same-origin");
      // The rest of the header set follows the foreign serve.
      expect(res.headers["x-dns-prefetch-control"]).toBe("off");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["access-control-allow-origin"]).toBe("null");
    }, seed);
  });

  it("should strip prefetch-family links from the served body when the doc is normalizable", async () => {
    await withServer(async (ctx) => {
      const res = await docPageOf(ctx.port, ctx.token, PAGE_DOC);

      for (const rel of ["dns-prefetch", "preconnect", "prefetch", "prerender", "modulepreload"]) {
        expect(res.body, `rel=${rel} must be stripped`).not.toContain(rel);
      }
      // Non-prefetch links and page content ride through untouched.
      expect(res.body).toContain('rel="stylesheet"');
      expect(res.body).toContain('rel="canonical"');
      expect(res.body).toContain('src="assets/a.png"');
    }, seed);
  });

  it("should leave the file byte-identical on disk after a stripped serve", async () => {
    await withServer(async (ctx) => {
      const file = join(ctx.workspace, "page", "index.html");
      const before = readFileSync(file, "utf8");
      await docPageOf(ctx.port, ctx.token, PAGE_DOC);

      expect(readFileSync(file, "utf8")).toBe(before);
      expect(before).toContain("dns-prefetch");
    }, seed);
  });

  it("should keep the off/off CSP for normalizable even when a grant and global allow modes exist", async () => {
    await withServer(async (ctx) => {
      const modes = await httpCall(ctx.port, {
        method: "POST",
        path: "/api/permissions",
        headers: withPost(ctx.token),
        body: JSON.stringify({ scripts: "allow", network: "allow" }),
      });
      expect(modes.status).toBe(200);

      const res = await docPageOf(ctx.port, ctx.token, PAGE_DOC);
      expect(res.status).toBe(200);
      expect(String(res.headers["content-security-policy"] ?? "")).toBe(FOREIGN_OFF_CSP);
    }, grantedSeed);
  });

  it("should ignore an ?annotate= token on a normalizable doc without consuming it", async () => {
    await withServer(async (ctx) => {
      // Mint a real token against the foreign doc, then spend that token
      // against the normalizable frame URL: the serve is the plain document
      // and the token stays live for its real binding.
      const mint = await httpCall(ctx.port, {
        method: "POST",
        path: `/api/doc/${encodeURIComponent("foreign.html")}/annotate`,
        headers: withPost(ctx.token),
        body: "{}",
      });
      expect(mint.status).toBe(200);
      const { frameUrl } = jsonBodyOf(mint) as { frameUrl: string };
      const token = /annotate=([A-Za-z0-9_-]{22})/u.exec(frameUrl)?.[1] ?? "";

      const entry = await httpCall(ctx.port, {
        path: `/s/${encodeURIComponent(PAGE_DOC)}`,
        headers: { cookie: cookieOf(ctx.token) },
      });
      const location = String(entry.headers["location"] ?? "");
      const plain = await httpCall(ctx.port, { path: location });
      const probed = await httpCall(ctx.port, { path: `${location}?annotate=${token}` });
      const forged = await httpCall(ctx.port, {
        path: `${location}?annotate=${"x".repeat(22)}`,
      });

      expect(probed.status).toBe(200);
      expect(probed.body).toBe(plain.body);
      expect(probed.body).not.toContain("nonce=");
      expect(String(probed.headers["content-security-policy"] ?? "")).toBe(FOREIGN_OFF_CSP);
      expect(forged.body).toBe(plain.body);

      // Not consumed: the foreign doc's own annotate URL still injects.
      const foreign = await httpCall(ctx.port, { path: frameUrl });
      expect(foreign.body).toContain("/__hr_annotator.js");
    }, seed);
  });

  it("should keep /info reporting cls=normalizable with trust=off and no permissions field", async () => {
    await withServer(async (ctx) => {
      const res = await httpCall(ctx.port, {
        path: `/api/doc/${encodeURIComponent(PAGE_DOC)}/info`,
        headers: { cookie: cookieOf(ctx.token) },
      });
      const info = jsonBodyOf(res) as Record<string, unknown>;

      expect(res.status).toBe(200);
      expect(info["cls"]).toBe("normalizable");
      expect(info["trust"]).toBe("off");
      expect("permissions" in info).toBe(false);
    }, seed);
  });

  it("should keep the foreign serve unchanged when the doc is foreign", async () => {
    await withServer(async (ctx) => {
      const res = await docPageOf(ctx.port, ctx.token, "foreign.html");

      expect(res.status).toBe(200);
      expect(String(res.headers["content-security-policy"] ?? "")).toBe(FOREIGN_OFF_CSP);
      expect(res.body).toBe(FOREIGN_DOC);
    }, seed);
  });
});

describe("/f/ serve · managed stays byte-identical", () => {
  it("should serve a managed doc with the same headers and bytes as before", async () => {
    await withServer(async (ctx) => {
      const res = await docPageOf(ctx.port, ctx.token, "managed-prefetch.html");

      expect(res.status).toBe(200);
      // Body bytes: the document comes back verbatim — prefetch links are
      // never stripped on the managed path.
      expect(res.body).toBe(MANAGED_PREFETCH_DOC);
      // Headers: the same pinned set the managed serve always carried.
      expect(String(res.headers["content-security-policy"] ?? "")).toBe(MANAGED_CSP);
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["x-dns-prefetch-control"]).toBe("off");
      expect(res.headers["access-control-allow-origin"]).toBe("null");
    }, seed);
  });
});
