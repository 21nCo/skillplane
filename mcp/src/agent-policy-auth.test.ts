import { expect, it } from "vitest";
import { requiredScopesForRequest } from "./auth.js";

function request(token: string, names: readonly string[]) {
  const calls = names.map((name, id) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name },
  }));
  return new Request("https://mcp.test.example/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(calls.length === 1 ? calls[0] : calls),
  });
}

it("requires the policy scope for keys and the publishing scope for OAuth", async () => {
  const names = ["skill_amendment_policy_update"];
  expect(await requiredScopesForRequest(request("spk_test-key", names))).toEqual([
    "skills:policy",
  ]);
  expect(await requiredScopesForRequest(request("test-oauth", names))).toEqual([
    "skills:publish",
  ]);
});

it("combines scopes over a batch without granting publication or either waiting action", async () => {
  const names = [
    "skill_candidates_waiting",
    "skill_candidate_withdraw",
    "skill_amendment_policy_update",
    "skill_candidate_approve",
    "skill_candidate_reject",
    "skill_version_lifecycle_update",
  ];
  expect(await requiredScopesForRequest(request("spk_test-key", names))).toEqual([
    "skills:amend",
    "skills:policy",
    "skills:publish",
    "skills:read",
  ]);
  expect(await requiredScopesForRequest(request("test-oauth", names))).toEqual([
    "skills:amend",
    "skills:publish",
    "skills:read",
  ]);
});
