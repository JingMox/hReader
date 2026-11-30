// This layer covers `parseArgs` for the two browser-facing commands:
// `native-host` (origin argv, --parent-window toleration, json pinned off) and
// `install-browser-host` (browser values, --uninstall exclusivity, path resolution).

import { describe, expect, it } from "vitest";

import { CWD, expectFailure, parse } from "./args-helpers";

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

describe("parseArgs · install-browser-host", () => {
  it("should default to --browser all and resolve --workspace absolutely", () => {
    const parsed = parse(["install-browser-host", "--workspace", "lib"], "/repo/sub");

    expect(parsed).toEqual({
      ok: true,
      intent: {
        kind: "installBrowserHost",
        browser: "all",
        uninstall: false,
        status: false,
        addWorkspace: "/repo/sub/lib",
        removeWorkspace: undefined,
        json: false,
        workspace: "/repo/sub",
        home: undefined,
      },
    });
  });

  it("should accept chrome|edge and carry --home verbatim-resolved", () => {
    const parsed = parse(
      ["install-browser-host", "--browser", "edge", "--home", "h", "--json"],
      CWD,
    );

    expect(parsed).toEqual({
      ok: true,
      intent: {
        kind: "installBrowserHost",
        browser: "edge",
        uninstall: false,
        status: false,
        addWorkspace: undefined,
        removeWorkspace: undefined,
        json: true,
        workspace: "/repo",
        home: "/repo/h",
      },
    });
  });

  it("should refuse any positional", () => {
    expectFailure(
      ["install-browser-host", "bogus"],
      "install-browser-host 不接受位置参数：bogus",
      "install-browser-host",
    );
    expectFailure(
      ["install-browser-host", "a", "b"],
      "install-browser-host 只接受 0 个位置参数，多出 1 个",
      "install-browser-host",
    );
  });

  it("should refuse an unknown --browser value", () => {
    expectFailure(
      ["install-browser-host", "--browser", "firefox"],
      "--browser 必须是 chrome | edge | all，收到：firefox",
      "install-browser-host",
    );
  });

  it("should refuse --uninstall combined with workspace flags", () => {
    expectFailure(
      ["install-browser-host", "--uninstall", "--workspace", "x"],
      "--uninstall 不能与 --workspace / --remove-workspace 同用",
      "install-browser-host",
    );
    expectFailure(
      ["install-browser-host", "--uninstall", "--remove-workspace", "y"],
      "--uninstall 不能与 --workspace / --remove-workspace 同用",
      "install-browser-host",
    );
  });

  it("should carry --status as a read-only switch, combinable with --json and --home", () => {
    const parsed = parse(["install-browser-host", "--status", "--json", "--home", "h"], CWD);

    expect(parsed).toEqual({
      ok: true,
      intent: {
        kind: "installBrowserHost",
        browser: "all",
        uninstall: false,
        status: true,
        addWorkspace: undefined,
        removeWorkspace: undefined,
        json: true,
        workspace: "/repo",
        home: "/repo/h",
      },
    });
  });

  it("should refuse --status combined with any mutating flag", () => {
    for (const argv of [
      ["install-browser-host", "--status", "--browser", "chrome"],
      ["install-browser-host", "--status", "--workspace", "x"],
      ["install-browser-host", "--status", "--remove-workspace", "y"],
      ["install-browser-host", "--status", "--uninstall"],
    ]) {
      expectFailure(
        argv,
        "--status 不能与 --browser / --workspace / --remove-workspace / --uninstall 同用",
        "install-browser-host",
      );
    }
  });

  it("should carry --remove-workspace verbatim and refuse positionals/unknown flags", () => {
    const parsed = parse(["install-browser-host", "--remove-workspace", "my-lib"]);
    expect(parsed).toEqual({
      ok: true,
      intent: {
        kind: "installBrowserHost",
        browser: "all",
        uninstall: false,
        status: false,
        addWorkspace: undefined,
        removeWorkspace: "my-lib",
        json: false,
        workspace: "/repo",
        home: undefined,
      },
    });

    expectFailure(
      ["install-browser-host", "pos"],
      "install-browser-host 不接受位置参数：pos",
      "install-browser-host",
    );
    expectFailure(["install-browser-host", "--strict"], "--strict", "install-browser-host");
  });
});
