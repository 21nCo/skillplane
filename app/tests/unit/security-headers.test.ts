import { describe, expect, it } from "vitest";
import { withBrowserSecurityHeaders } from "$lib/server/security-headers.js";

const basePolicy = "default-src 'self'; connect-src 'self'; object-src 'none'";

function html(policy = basePolicy): Response {
  return new Response("<p>Skillplane</p>", {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": policy,
    },
  });
}

describe("browser security headers", () => {
  it("clones responses whose headers are immutable", async () => {
    const source = await fetch("data:text/plain,regional response");
    expect(() => source.headers.set("x-test", "blocked")).toThrow();

    const response = withBrowserSecurityHeaders(source);

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("regional response");
    expect(response.headers.get("referrer-policy")).toBe(
      "strict-origin-when-cross-origin",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("permissions-policy")).toContain("camera=()");
  });

  it("adds only the selected runtime origin to the browser connection policy", () => {
    const source = html();
    const response = withBrowserSecurityHeaders(source, {
      projectKey: "test-project-key",
      host: "https://analytics.example.test",
    });
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'self'; connect-src 'self' https://analytics.example.test; object-src 'none'",
    );
    expect(source.headers.get("content-security-policy")).toBe(basePolicy);
  });

  it.each([
    [undefined, "us"],
    ["https://app.posthog.com", "us"],
    ["https://eu.posthog.com", "eu"],
    ["https://eu-assets.i.posthog.com", "eu"],
  ])("allows only the regional ingest and asset origins for %s", (host, region) => {
    const response = withBrowserSecurityHeaders(html(), {
      projectKey: "test-project-key",
      host,
    });
    expect(response.headers.get("content-security-policy")).toBe(
      `default-src 'self'; connect-src 'self' https://${region}.i.posthog.com https://${region}-assets.i.posthog.com; object-src 'none'`,
    );
  });

  it.each([
    { projectKey: "", host: "https://analytics.example.test" },
    { projectKey: "test-project-key", host: "https://*.example.test" },
  ])(
    "preserves the policy when analytics are disabled or the origin is invalid",
    ({ projectKey, host }) => {
      const response = withBrowserSecurityHeaders(html(), { projectKey, host });
      expect(response.headers.get("content-security-policy")).toBe(basePolicy);
    },
  );

  it.each(["connect-src 'none'", "connect-src 'NONE'", "CONNECT-SRC"])(
    "preserves a connection-denying %s directive",
    (directive) => {
      const policy = `default-src 'self'; ${directive}`;
      const response = withBrowserSecurityHeaders(html(policy), {
        projectKey: "test-project-key",
        host: "https://analytics.example.test",
      });
      expect(response.headers.get("content-security-policy")).toBe(policy);
    },
  );
});
