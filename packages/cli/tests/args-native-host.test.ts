// This layer covers `parseArgs` for `native-host`:
// origin argv, --parent-window toleration, json pinned off.

import { describe, expect, it } from "vitest";

import { expectFailure, parse } from "./args-helpers";

describe("parseArgs · native-host", () => {
  it("should capture the caller origin verbatim, with json pinned false", () => {
    const parsed = parse(["native-host", "chrome-extension://abc/"]);

    expect(parsed).toEqual({
      ok: true,
      intent: { kind: "nativeHost", json: false, origin: "chrome-extension://abc/" },
    });
  });

  it("should allow being launched without an origin (the refusal is the protocol's)", () => {
    expect(parse(["native-host"])).toEqual({
      ok: true,
      intent: { kind: "nativeHost", json: false, origin: undefined },
    });
  });

  it("should tolerate a --parent-window=<handle> second argv", () => {
    expect(parse(["native-host", "chrome-extension://abc/", "--parent-window=1234"])).toEqual({
      ok: true,
      intent: { kind: "nativeHost", json: false, origin: "chrome-extension://abc/" },
    });
  });

  it("should refuse extra positionals beyond the origin", () => {
    expectFailure(
      ["native-host", "chrome-extension://abc/", "bogus"],
      "native-host 最多接受 1 个位置参数，多出 1 个",
      "native-host",
    );
    expectFailure(
      ["native-host", "a", "--parent-window=1", "extra", "more"],
      "native-host 最多接受 1 个位置参数，多出 2 个",
      "native-host",
    );
  });

  it("should refuse flags outside the --json allowlist", () => {
    expectFailure(["native-host", "a", "--workspace", "/tmp"], "--workspace", "native-host");
  });
});
