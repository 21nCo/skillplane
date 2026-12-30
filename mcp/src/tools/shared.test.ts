import { expect, it, vi } from "vitest";
import { McpToolError } from "@skillplane/mcp-schema";
import { createSkillBundle, DomainError } from "@skillplane/domain";
import { createRetrievalAnalytics } from "../analytics.js";
import { finalizeMcpProtocolResponse } from "../client-profiles.js";
import {
  executeMutationTool,
  executeReadTool,
  mapMcpToolError,
  type McpToolRuntime,
} from "./shared.js";
import type { McpAuditRecord } from "../audit.js";

const caller = {
  agentId: "agent:test",
  agentName: "Codex",
  modelProvider: "OpenAI",
  modelName: "gpt-5.6",
  modelVersion: "2026-08-30",
  clientName: "Skillplane test",
  clientVersion: "1",
  runId: "run:test",
  sessionId: "session:test",
  conversationId: "conversation:test",
} as const;

function retrievalRuntime(kind: "oauth" | "service") {
  const capture = vi.fn();
  const record = vi.fn(async () => undefined);
  const analytics = createRetrievalAnalytics({ capture });
  const stageRetrieval = vi.fn(analytics.stage);
  const identity =
    kind === "oauth"
      ? { kind, actorType: "user", actorId: "user:test" }
      : {
          kind,
          actorType: "service_principal",
          actorId: "user:key-creator",
          servicePrincipalId: "service:test",
        };
  const runtime = {
    fencingEpoch: 1,
    identity,
    audit: { record },
    stageRetrieval,
  } as unknown as McpToolRuntime;
  const finalize = (payload: unknown) =>
    finalizeMcpProtocolResponse(
      Response.json(payload),
      runtime.identity,
      new Map(),
      () => undefined,
      analytics.hasPending() ? analytics.confirm : undefined,
    );
  return { runtime, capture, record, stageRetrieval, finalize };
}

const retrievalScope = {
  workspaceId: "workspace:test",
  skillId: "skill:test",
  versionId: "version:test",
};

it.each([
  ["skill_retrieve", "oauth"],
  ["skill_asset_retrieve", "service"],
] as const)(
  "captures %s for the authenticated %s actor after success",
  async (tool, kind) => {
    const { runtime, capture, record, finalize } = retrievalRuntime(kind);
    const response = await executeReadTool(runtime, tool, caller, async (execution) => {
      execution.setScope({
        ...retrievalScope,
        ...(tool === "skill_retrieve" ? { contextId: "context:test" } : {}),
      });
      return {
        output: {
          requestId: execution.requestId,
          instructions: "test-private-body",
          note: "test-private-note",
        },
      };
    });

    expect(response.isError).toBeFalsy();
    expect(capture).not.toHaveBeenCalled();
    await finalize({ jsonrpc: "2.0", id: 1, result: response });
    expect(record).toHaveBeenCalledBefore(capture);
    expect(capture.mock.calls.flat()).toEqual([
      {
        distinctId: kind === "service" ? "service:test" : "user:test",
        event: "skill_retrieved",
        groups: { workspace: "workspace:test" },
        properties: {
          workspaceId: "workspace:test",
          tool,
          skillId: "skill:test",
          versionId: "version:test",
          clientName: caller.clientName,
          agentName: caller.agentName,
          ...(tool === "skill_retrieve" ? { contextId: "context:test" } : {}),
          ...(kind === "service" ? { $process_person_profile: false } : {}),
        },
      },
    ]);
  },
);

it("does not capture rejected retrievals or retrievals with failed audit writes", async () => {
  const { runtime, stageRetrieval, record } = retrievalRuntime("oauth");
  const denied = await executeReadTool(
    runtime,
    "skill_retrieve",
    caller,
    async (execution) => {
      execution.setScope(retrievalScope);
      throw new McpToolError("WORKSPACE_FORBIDDEN", "Test denied request", {
        status: 403,
      });
    },
  );
  expect(denied.isError).toBe(true);
  record.mockRejectedValueOnce(new Error("test audit failure"));
  const failed = await executeReadTool(
    runtime,
    "skill_asset_retrieve",
    caller,
    async (execution) => {
      execution.setScope(retrievalScope);
      return { output: { text: "test-private-asset" } };
    },
  );
  expect(failed.isError).toBe(true);
  expect(stageRetrieval).not.toHaveBeenCalled();
});

const testBasicCredential = Buffer.from("test-user:test-password").toString("base64");

it.each([
  ["test-person@example.test", "Bearer test-api-token"],
  [
    ["spo", "test-oauth-access-token"].join("_"),
    ["spr", "test-oauth-refresh-token"].join("_"),
  ],
  [
    ["agent", "phx", "test-posthog-personal-key"].join("_"),
    ["phc", "test-posthog-project-token"].join("_"),
  ],
  [
    `Authorization: Basic ${testBasicCredential}`,
    "password=test-password",
  ],
  [
    `client_Authorization=Basic ${testBasicCredential}`,
    "password=test-password",
  ],
  [
    `Authorization="Basic ${testBasicCredential}"`,
    `{"Authorization":"Basic ${testBasicCredential}"}`,
  ],
] as const)(
  "redacts sensitive caller-declared strings",
  async (clientName, agentName) => {
    const { runtime, capture, finalize } = retrievalRuntime("service");
    const privateCaller = { ...caller, clientName, agentName };

    const response = await executeReadTool(
      runtime,
      "skill_retrieve",
      privateCaller,
      async (execution) => {
        execution.setScope(retrievalScope);
        return {
          output: { requestId: execution.requestId, instructions: "test-private-body" },
        };
      },
    );
    await finalize({ jsonrpc: "2.0", id: 1, result: response });

    expect(capture.mock.calls.flat()).toEqual([
      {
        distinctId: "service:test",
        event: "skill_retrieved",
        groups: { workspace: "workspace:test" },
        properties: {
          workspaceId: "workspace:test",
          tool: "skill_retrieve",
          skillId: "skill:test",
          versionId: "version:test",
          $process_person_profile: false,
        },
      },
    ]);
  },
);

it("keeps retrievals successful when product analytics capture throws", async () => {
  const { runtime, capture, finalize } = retrievalRuntime("oauth");
  capture.mockImplementationOnce(() => {
    throw new Error("test analytics failure");
  });
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const response = await executeReadTool(
      runtime,
      "skill_retrieve",
      caller,
      async (execution) => {
        execution.setScope(retrievalScope);
        return {
          output: { requestId: execution.requestId, instructions: "test-private-body" },
        };
      },
    );
    expect(response.isError).toBeFalsy();
    await finalize({ jsonrpc: "2.0", id: 1, result: response });
    expect(capture).toHaveBeenCalledOnce();
  } finally {
    consoleError.mockRestore();
  }
});

it("captures only protocol-confirmed retrievals when a batch also contains a rejected output", async () => {
  const { runtime, capture, finalize } = retrievalRuntime("oauth");
  const retrieve = () =>
    executeReadTool(runtime, "skill_asset_retrieve", caller, async (execution) => {
      execution.setScope(retrievalScope);
      return { output: { requestId: execution.requestId, text: "test-asset" } };
    });
  const [accepted, rejected] = await Promise.all([retrieve(), retrieve()]);
  expect(capture).not.toHaveBeenCalled();

  const payload = [
    { jsonrpc: "2.0", id: 2, result: { ...rejected, isError: true } },
    { jsonrpc: "2.0", id: 1, result: accepted },
  ];
  await finalize(payload);
  await finalize(payload);

  expect(capture).toHaveBeenCalledOnce();
});

for (const [kind, execute] of [
  ["mutation", executeMutationTool],
  ["read", executeReadTool],
] as const) {
  for (const [code, status] of [
    ["WORKSPACE_FORBIDDEN", 403],
    ["SKILL_VERSION_CONFLICT", 409],
  ] as const) {
    it(`preserves ${kind} ${code} while auditing a moved workspace`, async () => {
      const record = vi.fn(async (event: McpAuditRecord) => {
        if (event.fencingEpoch !== 9) throw new Error("stale routing epoch");
      });
      const runtime = {
        fencingEpoch: 9,
        identity: { actorType: "service_principal", actorId: "service:test" },
        audit: { record, recordBatch: async () => undefined },
      } as unknown as McpToolRuntime;
      const response = await execute(
        runtime,
        "skill_amend",
        caller,
        async (execution) => {
          execution.setScope({ workspaceId: "workspace:moved" });
          throw new McpToolError(code, "Expected failure", { status });
        },
      );
      expect(response.isError).toBe(true);
      const content = response.content[0];
      if (content?.type !== "text") throw new Error("Expected error response");
      expect(JSON.parse(content.text).error.code).toBe(code);
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: "workspace:moved",
          fencingEpoch: 9,
          errorCode: code,
          outcome: status === 403 ? "denied" : "error",
        }),
      );
    });
  }
}

it("rejects a root AGENTS.md skill asset as a non-retryable 400 path error", async () => {
  const error = await createSkillBundle({
    kind: "skill",
    name: "Skill",
    slug: "skill",
    description: "",
    tags: [],
    instructions: "# Skill\n",
    assets: [{ path: "AGENTS.md", content: "# Agents\n" }],
  }).catch((caught: unknown) => caught);
  const mapped = mapMcpToolError(error);
  expect(mapped).toMatchObject({
    code: "SKILL_PATH_INVALID",
    status: 400,
    retryable: false,
  });
});

it("preserves the full count and bounds the JSON by dropping whole entries", () => {
  const entry = {
    field: "changes[0].path",
    fault: "test fault".repeat(35),
    expected: "A unique amendable bundle path",
  };
  const all = Array.from({ length: 60 }, (_, index) => ({
    ...entry,
    field: `changes[${index}].path`,
  }));
  const error = mapMcpToolError(
    new DomainError("SKILL_PATH_INVALID", "test fault", 400, {
      field: all[0]?.field,
      faults: JSON.stringify(all),
      faultCount: all.length,
    }),
  );
  expect(error.code).toBe("SKILL_PATH_INVALID");
  expect(error.details?.faultCount).toBe(60);
  const text = String(error.details?.faults);
  expect(text.length).toBeLessThanOrEqual(16_384);
  const parsed = JSON.parse(text) as unknown[];
  expect(parsed.length).toBeGreaterThan(1);
  expect(parsed.length).toBeLessThan(50);
  expect(parsed).toEqual(all.slice(0, parsed.length));
});
