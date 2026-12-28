import { readBearerToken } from "@mcpfn/auth";
import { expect, it } from "vitest";

it("accepts bearer credentials only from the authorization header", () => {
  const endpoint = new URL("https://mcp.example.test/mcp");

  expect(
    readBearerToken(
      new Request(endpoint, {
        headers: { authorization: "Bearer test-header-credential" },
      }),
    ),
  ).toBe("test-header-credential");
  endpoint.searchParams.set("access_token", "test-query-credential");
  expect(readBearerToken(new Request(endpoint))).toBeUndefined();
});
