import type { RequestEvent } from "@sveltejs/kit";
import { describe, expect, it, vi } from "vitest";

vi.mock("$env/dynamic/public", () => ({ env: {} }));
vi.mock("@skillplane/api", () => ({ appVersionPath: "/version" }));
vi.mock("$lib/server/api.js", () => ({
  api: { fetch: vi.fn() },
  runtimeBindings: () => ({}),
}));

const { handle } = await import("../../src/hooks.server.js");

async function respond(path: string, response = new Response("<p>app</p>")) {
  const url = new URL(path, "https://app.example.test");
  const event = {
    url,
    request: new Request(url),
    platform: undefined,
  } as RequestEvent;
  return handle({ event, resolve: () => response });
}

describe("signed-out page indexing", () => {
  it.each([
    "/sign-in?next=/workspaces",
    "/verify",
    "/invitations/test-token",
    "/oauth/consent",
  ])("sends noindex on %s", async (path) => {
    const response = await respond(path);

    expect(response.headers.get("x-robots-tag")).toBe("noindex");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("sends noindex on a sign-in redirect", async () => {
    const response = await respond(
      "/sign-in",
      new Response(null, { status: 303, headers: { location: "/workspaces" } }),
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/workspaces");
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
  });

  it("sends noindex on an error response", async () => {
    const response = await respond(
      "/invitations/test-token",
      new Response("error", { status: 500 }),
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
  });

  it.each([
    "/",
    "/workspaces",
    "/skills/test-workspace/test-skill",
    "/sign-in-help",
    "/invitations",
    "/settings/verify",
  ])("leaves %s without the header", async (path) => {
    const response = await respond(path);

    expect(response.headers.has("x-robots-tag")).toBe(false);
  });
});
