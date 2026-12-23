import type { RequestEvent } from "@sveltejs/kit";
import { describe, expect, it, vi } from "vitest";

vi.mock("$env/dynamic/public", () => ({ env: {} }));
vi.mock("@skillplane/api", () => ({ appVersionPath: "/version" }));
vi.mock("$lib/server/api.js", () => ({
  api: { fetch: vi.fn() },
  runtimeBindings: () => ({}),
}));

vi.mock("$lib/server/browser-session.js", () => ({ loadBrowserSession: vi.fn() }));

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

it.each([
  ["/sign-in?from=hero-b&entry_from=Rejected-Entry", "strict-origin"],
  ["/sign-in?from=hero-b&%65ntry%5Ffrom=Rejected-Entry", "strict-origin"],
  ["/sign-in?from=hero-b", "strict-origin-when-cross-origin"],
])("keeps entry_from out of the Referer header after %s", async (path, policy) => {
  const response = await respond(path);

  expect(response.headers.get("referrer-policy")).toBe(policy);
});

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

  it.each([
    "/%73ign-in",
    "/%76erify",
    "/%69nvitations/test-token",
    "/oauth/%63onsent",
    "/invitations/%E0",
  ])("sends noindex on the encoded URL %#", async (path) => {
    const response = await respond(path);

    expect(response.headers.get("x-robots-tag")).toBe("noindex");
  });

  it("drops the etag so a repeat visit gets the full response, not a 304", async () => {
    const etag = '"test-etag"';
    const signIn = await respond(
      "/sign-in",
      new Response("<p>app</p>", { headers: { etag } }),
    );
    const other = await respond(
      "/workspaces",
      new Response("<p>app</p>", { headers: { etag } }),
    );

    expect(signIn.headers.has("etag")).toBe(false);
    expect(other.headers.get("etag")).toBe(etag);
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

  it.each([
    ["/sign-in/?next=/workspaces", "/sign-in?next=/workspaces"],
    ["/verify/", "/verify"],
    ["/invitations/test-token/", "/invitations/test-token"],
    ["/oauth/%63onsent/", "/oauth/%63onsent"],
  ])("sends noindex on the trailing-slash redirect from %#", async (path, location) => {
    const response = await respond(path);

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(location);
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
  });

  it("returns 400 without a redirect for a malformed invitation URL ending in a slash", async () => {
    const response = await respond(
      "/invitations/%E0%A4%A/",
      new Response("Malformed URI", { status: 400 }),
    );

    expect(response.status).toBe(400);
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
  });

  it("still redirects a valid encoded invitation URL ending in a slash", async () => {
    const response = await respond("/invitations/%E0%A4%85/?from=test");

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("/invitations/%E0%A4%85?from=test");
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
  });

  it("lets the hook handle trailing slashes on every signed-out page", async () => {
    const pages = await Promise.all([
      import("../../src/routes/sign-in/+page.server.js"),
      import("../../src/routes/verify/+page.server.js"),
      import("../../src/routes/invitations/[token]/+page.js"),
      import("../../src/routes/oauth/consent/+page.js"),
    ]);

    expect(pages.map((page) => page.trailingSlash)).toEqual(Array(4).fill("ignore"));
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
    "/invitations/skills/test-skill",
    "/workspaces/",
    "/settings/verify",
  ])("leaves %s without the header", async (path) => {
    const response = await respond(path);

    expect(response.headers.has("x-robots-tag")).toBe(false);
  });
});
