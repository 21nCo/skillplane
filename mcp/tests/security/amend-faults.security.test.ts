import { afterEach, expect, it, vi } from "vitest";
import {
  DECLARED_CALLER,
  harness,
  rawCall,
} from "../support/client-profile-contract.js";

const base = {
  skillId: "skill:test",
  baseVersionId: "version:test",
  idempotencyKey: "test-amend-faults",
  changes: [{ operation: "add", path: "references/test.md", content: "test" }],
  learning: {
    summary: "Test amendment",
    observation: "Test observation",
    rationale: "Test rationale",
    confidence: "high",
    evidenceUnavailableReason: "Test evidence unavailable",
    validationNotRunReason: "Test validation not run",
  },
  caller: DECLARED_CALLER,
};

function target() {
  const target = harness({ kind: "service" });
  const pool = target.services.controlDatabase.pool;
  const query = pool.query;
  Object.assign(pool, {
    async query(sql: string, params: unknown[]) {
      const result = await query(sql, params);
      if (!sql.includes("FROM service_principals")) return result;
      return {
        ...result,
        rows: result.rows.map((row) => ({
          ...row,
          scopes: ["skills:read", "skills:amend"],
        })),
      };
    },
  });
  return target;
}

async function refusal(
  name: string,
  args: Record<string, unknown>,
  code = "MCPFN_INVALID_ARGUMENTS",
) {
  const response = await rawCall(target(), {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(response.status).toBe(200);
  const body = await response.text();
  const { result } = JSON.parse(body);
  expect(result.isError).toBe(true);
  const payload = JSON.parse(result.content[0].text);
  expect(payload.ok).toBe(false);
  expect(payload.error.code).toBe(code);
  return { body, result, error: payload.error };
}

afterEach(() => vi.restoreAllMocks());

it("returns operation, learning, caller and unknown-field faults in one HTTP refusal", async () => {
  const { body, error } = await refusal("skill_amend", {
    ...base,
    changes: [{ ...base.changes[0], expectedSha256: false }],
    learning: { ...base.learning, evidenceUnavailableReason: null },
    caller: { ...DECLARED_CALLER, agentName: undefined },
    testField: "test-unknown-value",
  });
  expect(body).not.toContain("test-unknown-value");
  const faults = JSON.parse(error.details.faults);
  expect(faults.map((entry: { field: string }) => entry.field)).toEqual([
    "arguments.[unknown]",
    "changes[0].expectedSha256",
    "learning.evidence",
    "caller.agentName",
  ]);
  expect(faults[1]).toEqual({
    field: "changes[0].expectedSha256",
    fault: "leave it out or send null for a new file",
    expected: "leave it out or send null for a new file",
  });
  expect(error.message).toBe(faults[0].fault);
  expect(error.details).toMatchObject({
    field: faults[0].field,
    faultCount: 4,
    lifecycleStage: "input-validation",
    issues: expect.arrayContaining([
      expect.objectContaining({
        keyword: "additionalProperties",
        instancePath: "/",
        rejectedProperty: "testField",
      }),
    ]),
  });
});

it("names a plain unknown field even when the schema stops at a missing caller", async () => {
  const { error } = await refusal("skill_amend", {
    ...base,
    caller: undefined,
    testField: true,
  });
  expect(error.details.issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ keyword: "required", missingProperty: "caller" }),
      expect.objectContaining({
        keyword: "additionalProperties",
        instancePath: "/",
        rejectedProperty: "testField",
      }),
    ]),
  );
});

it("names a plain unknown amendment field only in the caller's response", async () => {
  const logs = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const { error } = await refusal("skill_amend", { ...base, testOnlyField: true });
  expect(error.details.issues).toContainEqual(
    expect.objectContaining({ rejectedProperty: "testOnlyField" }),
  );
  const logged = JSON.stringify(logs.mock.calls);
  expect(logged).toContain("mcp.tool.rejected_before_handler");
  expect(logged).not.toContain("testOnlyField");
});

it("collects faults when a whitespace-only summary passes the wire schema", async () => {
  const { error } = await refusal(
    "skill_amend",
    {
      ...base,
      learning: { ...base.learning, summary: "   ", observation: "   " },
    },
    "LEARNING_METADATA_INVALID",
  );
  expect(JSON.parse(error.details.faults)).toEqual([
    expect.objectContaining({ field: "learning.summary" }),
    expect.objectContaining({ field: "learning.observation" }),
  ]);
});

it("returns 50 complete faults and the full count for 60 faults", async () => {
  const { error } = await refusal("skill_amend", {
    ...base,
    changes: Array.from({ length: 60 }, (_, index) => ({
      operation: "add",
      path: `references/test-${index}.md`,
      content: "test",
      expectedSha256: false,
    })),
  });
  expect(error.details.faultCount).toBe(60);
  expect(JSON.parse(error.details.faults)).toEqual(
    Array.from({ length: 50 }, (_, index) => ({
      field: `changes[${index}].expectedSha256`,
      fault: "leave it out or send null for a new file",
      expected: "leave it out or send null for a new file",
    })),
  );
});

it("keeps secret-like values, file paths and keys out of the HTTP refusal and logs", async () => {
  const logs = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const fakeSecret = "ghp_" + "test-fake-key-value";
  const { body, error } = await refusal("skill_amend", {
    ...base,
    changes: [{ operation: fakeSecret, path: `../${fakeSecret}` }],
    [fakeSecret]: fakeSecret,
  });
  expect(body).not.toContain(fakeSecret);
  expect(JSON.stringify(logs.mock.calls)).not.toContain(fakeSecret);
  expect(error.details.faultCount).toBe(3);
  expect(error.details.issues).toContainEqual(
    expect.objectContaining({ rejectedProperty: "[unknown]" }),
  );
  expect(error.details.faults).toContain("changes[0].path");
  expect(error.details.faults).toContain("arguments.[unknown]");
});

it("keeps unknown keys out of issue paths when schema issues reach the validation cap", async () => {
  const fakeSecret = "ghp_" + "test-fake-key-value";
  const unknown = Object.fromEntries(
    Array.from({ length: 60 }, (_, index) => [`${fakeSecret}-${index}`, true]),
  );
  const { body, error } = await refusal("skill_amend", {
    ...base,
    caller: { ...DECLARED_CALLER, agentName: false, ...unknown },
  });
  expect(body).not.toContain(fakeSecret);
  expect(error.details.faultCount).toBe(61);
});

it("keeps another tool's refusal bytes", async () => {
  const { result } = await refusal("workspaces_list", {});
  expect(result).toEqual({
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            ok: false,
            error: {
              code: "MCPFN_INVALID_ARGUMENTS",
              message: "Invalid arguments for workspaces_list",
              details: {
                issues: [
                  {
                    path: "/",
                    instancePath: "/",
                    schemaPath: "#/required",
                    keyword: "required",
                    message: 'must have required property "caller"',
                    missingProperty: "caller",
                  },
                ],
                lifecycleStage: "input-validation",
                profile: { id: "skillplane/service-principal", version: "1" },
              },
            },
          },
          null,
          2,
        ),
      },
    ],
  });
});
