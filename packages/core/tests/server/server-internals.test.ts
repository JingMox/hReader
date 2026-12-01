// This layer unit-tests two `server.ts` fallback arms that the public API cannot
// reach, exposed as `@internal` exports. Imported straight from
// `../../src/server/server` (**not** via the `@hreader/core` public surface):
// they are not external contract — this just makes the `req.url ?? "/"` and
// `address === null | string` parser/runtime invariants testable.

import { describe, expect, it } from "vitest";

import { baseUrlOf, portFrom } from "../../src/server/server";

describe("baseUrlOf · base address with a missing request line", () => {
  it("should fall back to / when the raw url is undefined", () => {
    const url = baseUrlOf(undefined, 7421);

    expect(url.href).toBe("http://127.0.0.1:7421/");
    expect(url.pathname).toBe("/");
  });

  it("should keep the path and query of a real request line", () => {
    const url = baseUrlOf("/api/doc/doc.html/outline?last=7", 7421);

    expect(url.origin).toBe("http://127.0.0.1:7421");
    expect(url.pathname).toBe("/api/doc/doc.html/outline");
    expect(url.search).toBe("?last=7");
  });

  it("should keep a bare origin-form path untouched", () => {
    expect(baseUrlOf("/api/events", 7421).href).toBe("http://127.0.0.1:7421/api/events");
  });
});

describe("portFrom · the three shapes of a listening port", () => {
  it("should use the fallback when the server is not listening", () => {
    expect(portFrom(null, 9)).toBe(9);
  });

  it("should use the fallback for a unix socket path", () => {
    expect(portFrom("/tmp/hr.sock", 9)).toBe(9);
  });

  it("should use the port the address reports, even when it is 0", () => {
    expect(portFrom({ address: "127.0.0.1", family: "IPv4", port: 0 }, 9)).toBe(0);
    expect(portFrom({ address: "::1", family: "IPv6", port: 61_234 }, 9)).toBe(61_234);
  });
});
