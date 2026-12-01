// The "foreign HTML permissions" section of preferences: reads and writes only go through core's
// /api/permissions — never webview prefs (the server cannot reach local storage). When the GET
// fails, both boxes stay disabled; the placeholder "per-document" is never written back as truth.
import { describe, expect, it, vi, type Mock } from "vitest";
import type { HTMLSelectElement } from "happy-dom";

import { createSandbox, mustGet } from "./harness.ts";
import type { Sandbox } from "./harness.ts";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** happy-dom's fetch uses the real network: swap in a controllable stub per the harness's Object.assign convention. */
function stubModesFetch(s: Sandbox, modes: unknown, status = 200): Mock {
  const fetchMock = vi.fn((input: unknown) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : String((input as { url?: unknown }).url);
    const body = url === "/api/permissions" ? JSON.stringify({ modes }) : "{}";
    return Promise.resolve(new s.window.Response(body, { status }));
  });
  Object.assign(s.window, { fetch: fetchMock });
  return fetchMock;
}

function permSelects(s: Sandbox): { scripts: HTMLSelectElement; network: HTMLSelectElement } {
  return {
    scripts: mustGet(s.document, "#hrd-set-perm-scripts") as HTMLSelectElement,
    network: mustGet(s.document, "#hrd-set-perm-network") as HTMLSelectElement,
  };
}

/** Open the settings modal and wait for the refill Promise to settle; returns the fetch spy for assertions. */
async function openSettings(s: Sandbox, modes: unknown): Promise<Mock> {
  const fetchMock = stubModesFetch(s, modes);
  s.hrd.openSettingsModal();
  await flush();
  return fetchMock;
}

describe("settings modal · foreign HTML permissions", () => {
  it("should GET /api/permissions on open and refill both three-way selects", async () => {
    const s = createSandbox();
    const fetchMock = await openSettings(s, { scripts: "allow", network: "deny" });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/permissions",
      expect.objectContaining({ credentials: "same-origin" }),
    );
    const { scripts, network } = permSelects(s);
    expect(scripts.value).toBe("allow");
    expect(network.value).toBe("deny");
    expect(scripts.disabled).toBe(false);
    expect(network.disabled).toBe(false);
    s.dispose();
  });

  it("should POST both modes to /api/permissions on Done (without landing in prefs)", async () => {
    const s = createSandbox();
    await openSettings(s, { scripts: "per-doc", network: "per-doc" });
    const post = vi.fn().mockResolvedValue({ modes: { scripts: "deny", network: "allow" } });
    s.hrd.apiPost = post;

    const { scripts, network } = permSelects(s);
    scripts.value = "deny";
    network.value = "allow";
    (mustGet(s.document, "#hrd-set-done") as HTMLSelectElement).click();
    await flush();

    expect(post).toHaveBeenCalledWith("/api/permissions", {
      scripts: "deny",
      network: "allow",
    });
    expect(s.hrd.state.prefs).not.toHaveProperty("scripts");
    s.dispose();
  });

  it("should keep both boxes disabled and stop Done writing permissions on GET failure", async () => {
    const s = createSandbox();
    Object.assign(s.window, {
      fetch: vi.fn(() => Promise.resolve(new s.window.Response("{}", { status: 500 }))),
    });
    s.hrd.openSettingsModal();
    await flush();

    const { scripts, network } = permSelects(s);
    expect(scripts.disabled).toBe(true);
    expect(network.disabled).toBe(true);

    const post = vi.fn().mockResolvedValue({});
    s.hrd.apiPost = post;
    (mustGet(s.document, "#hrd-set-done") as HTMLSelectElement).click();
    await flush();
    expect(
      post.mock.calls.filter((call) => call[0] === "/api/permissions"),
      "占位值不许写回服务端",
    ).toHaveLength(0);
    s.dispose();
  });

  it("should restore both global settings to per-document on Reset to defaults", async () => {
    const s = createSandbox();
    await openSettings(s, { scripts: "allow", network: "allow" });
    const post = vi.fn().mockResolvedValue({ modes: { scripts: "per-doc", network: "per-doc" } });
    s.hrd.apiPost = post;

    (mustGet(s.document, "#hrd-set-reset") as HTMLSelectElement).click();
    await flush();

    expect(post).toHaveBeenCalledWith("/api/permissions", {
      scripts: "per-doc",
      network: "per-doc",
    });
    s.dispose();
  });

  it("should neither crash nor unlock the selects on malformed modes", async () => {
    const s = createSandbox();
    await openSettings(s, "garbage");
    const { scripts, network } = permSelects(s);
    expect(scripts.disabled).toBe(true);
    expect(network.disabled).toBe(true);
    s.dispose();
  });

  it("should keep both selects disabled and write nothing when modes carry out-of-range values", async () => {
    // `modes` shaped like an object but with values outside the enum is just as
    // malformed as "garbage": enabling the selects would put "" in the field and
    // Done would POST a body the server must reject — the same lock-up applies.
    const s = createSandbox();
    await openSettings(s, { scripts: "bogus", network: "deny" });
    const { scripts, network } = permSelects(s);
    expect(scripts.disabled).toBe(true);
    expect(network.disabled).toBe(true);

    const post = vi.fn().mockResolvedValue({});
    s.hrd.apiPost = post;
    (mustGet(s.document, "#hrd-set-done") as HTMLSelectElement).click();
    await flush();
    expect(
      post.mock.calls.filter((call) => call[0] === "/api/permissions"),
      "越界模式值不许写回服务端",
    ).toHaveLength(0);
    s.dispose();
  });
});
