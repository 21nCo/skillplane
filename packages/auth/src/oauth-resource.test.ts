import { describe, expect, it } from "vitest";
import {
  protectedResourceChallenge,
  protectedResourceMetadata,
} from "./oauth-resource.js";

const MCP_RESOURCE = "https://mcp.skillplane.dev/mcp";
const runtime = { issuer: "https://app.skillplane.dev", resource: MCP_RESOURCE };

describe("OAuth protected resource", () => {
  it("advertises the full sorted scope list and the Skillplane MCP resource name", () => {
    expect(protectedResourceMetadata(runtime)).toEqual({
      resource: MCP_RESOURCE,
      authorization_servers: ["https://app.skillplane.dev"],
      scopes_supported: [
        "audit:read",
        "contexts:read",
        "contexts:write",
        "skills:amend",
        "skills:publish",
        "skills:read",
        "skills:write",
      ],
      bearer_methods_supported: ["header"],
      resource_name: "Skillplane MCP",
    });
  });

  it("omits unknown scopes from the exact insufficient-scope challenge", () => {
    expect(
      protectedResourceChallenge(runtime, {
        error: "insufficient_scope",
        scopes: ["skills:read", "not-a-scope"],
      }),
    ).toBe(
      'Bearer resource_metadata="https://mcp.skillplane.dev/.well-known/oauth-protected-resource/mcp", error="insufficient_scope", error_description="The Bearer credential lacks required scopes", scope="skills:read"',
    );
  });
});
