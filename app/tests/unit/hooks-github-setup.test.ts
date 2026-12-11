import type { RequestEvent } from "@sveltejs/kit";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.fn();

vi.mock("$env/dynamic/public", () => ({ env: {} }));
vi.mock("@skillplane/api", () => ({ appVersionPath: "/version" }));
vi.mock("$lib/server/api.js", () => ({
  api: { fetch: apiFetch },
  runtimeBindings: () => ({}),
}));

const { handle } = await import("../../src/hooks.server.js");

function event(path: string) {
  const url = new URL(path, "https://app.example.test");
  return { url, request: new Request(url), platform: undefined } as RequestEvent;
}

describe("GitHub App setup callback forwarding", () => {
  beforeEach(() => {
    apiFetch.mockReset();
    apiFetch.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: {
          location: "/settings/github?github_connected=1",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      }),
    );
  });

  it("hands /github/setup to the API and keeps its redirect headers", async () => {
    const resolve = vi.fn();
    const response = await handle({
      event: event("/github/setup?state=test-state&code=test-code"),
      resolve,
    });

    expect(resolve).not.toHaveBeenCalled();
    expect(apiFetch).toHaveBeenCalledTimes(1);
    const forwarded = new URL((apiFetch.mock.calls[0]?.[0] as Request).url);
    expect(forwarded.pathname).toBe("/github/setup");
    expect(forwarded.searchParams.get("state")).toBe("test-state");
    expect(forwarded.searchParams.get("code")).toBe("test-code");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/settings/github?github_connected=1",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it.each(["/github/setup/", "/github/setupx", "/github"])(
    "renders %s with the app instead",
    async (path) => {
      const resolve = vi.fn().mockResolvedValue(new Response("<p>app</p>"));
      await handle({ event: event(path), resolve });

      expect(apiFetch).not.toHaveBeenCalled();
      expect(resolve).toHaveBeenCalledTimes(1);
    },
  );
});
