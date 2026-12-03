import { expect, it, vi } from "vitest";
import { McpToolError } from "@skillplane/mcp-schema";
import { createSkillBundle } from "@skillplane/domain";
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
    posthog: { capture },
  } as unknown as McpToolRuntime;
  return { runtime, capture, record };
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
    const { runtime, capture, record } = retrievalRuntime(kind);
    const response = await executeReadTool(runtime, tool, caller, async (execution) => {
      execution.setScope({
        ...retrievalScope,
        ...(tool === "skill_retrieve" ? { contextId: "context:test" } : {}),
      });
      return {
        output: { instructions: "test-private-body", note: "test-private-note" },
      };
    });

    expect(response.isError).toBeFalsy();
    expect(record).toHaveBeenCalledBefore(capture);
    expect(capture.mock.calls.flat()).toEqual([
      {
        distinctId: kind === "service" ? "service:test" : "user:test",
        event: "skill_retrieved",
        groups: { workspace: "workspace:test" },
        properties: {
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
  const { runtime, capture, record } = retrievalRuntime("oauth");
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
  expect(capture).not.toHaveBeenCalled();
});

it("redacts email addresses and credentials in caller-declared names", async () => {
  const { runtime, capture } = retrievalRuntime("oauth");
  const privateCaller = {
    ...caller,
    clientName: "test-person@example.test",
    agentName: "Bearer test-api-token",
  };

  await executeReadTool(runtime, "skill_retrieve", privateCaller, async (execution) => {
    execution.setScope(retrievalScope);
    return { output: { instructions: "test-private-body" } };
  });

  expect(capture.mock.calls.flat()).toEqual([
    {
      distinctId: "user:test",
      event: "skill_retrieved",
      groups: { workspace: "workspace:test" },
      properties: {
        tool: "skill_retrieve",
        skillId: "skill:test",
        versionId: "version:test",
      },
    },
  ]);
});

it("keeps retrievals successful when product analytics capture throws", async () => {
  const { runtime, capture } = retrievalRuntime("oauth");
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
        return { output: { instructions: "test-private-body" } };
      },
    );
    expect(response.isError).toBeFalsy();
    expect(capture).toHaveBeenCalledOnce();
  } finally {
    consoleError.mockRestore();
  }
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
