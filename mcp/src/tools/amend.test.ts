import type { McpToolRuntime } from "./shared.js";
import {
  skillAmendInputSchema,
  skillAmendOutputSchema,
  type SkillAmendInput,
} from "@skillplane/mcp-schema";
import { collectAmendmentInput, type AmendmentService } from "@skillplane/domain";
import type { McpFnRequestExtra } from "@mcpfn/core";
import { skillplaneMcpDeclaration } from "../server.js";

import { beforeEach, describe, expect, it, vi } from "vitest";

const resolveSkill = vi.hoisted(() => vi.fn());

vi.mock("./resolve.js", () => ({ resolveSkill }));

import { rejectInvalidSkillAmend, skillAmend } from "./amend.js";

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

describe("skillAmend", () => {
  beforeEach(() => {
    resolveSkill.mockReset();
  });

  it("forwards the trusted gateway fencing epoch to auto-publication", async () => {
    const principal = {
      kind: "service",
      actorId: "service:test",
      servicePrincipalId: "service:test",
      userId: null,
      workspaceId: "workspace:test",
      role: "admin",
      scopes: ["skills:amend"],
    } as const;
    resolveSkill.mockImplementation(async (_runtime, execution) => {
      execution.setScope({
        workspaceId: "workspace:test",
        resourceType: "skill",
        resourceId: "skill:test",
        skillId: "skill:test",
      });
      return { id: "skill:test", principal };
    });
    const amend = vi.fn(async () => ({
      candidate: {
        id: "skill-version:candidate",
        revision: 2,
        semanticVersion: "1.0.1",
        digest: `sha256:${"a".repeat(64)}`,
        createdAt: "2026-08-30T00:00:00.000Z",
        publishedAt: "2026-08-30T00:00:00.000Z",
      },
      review: { id: "review:test", status: "approved" },
      policyDecision: {
        outcome: "auto_publish",
        reason: "trusted_rule_matched",
        matchedRule: 0,
      },
      autoPublished: true,
    }));
    const audit = {
      record: vi.fn(async () => undefined),
      recordBatch: vi.fn(async () => undefined),
    };
    const runtime = {
      services: { amendmentService: { amend } },
      identity: {
        kind: "service",
        actorType: "service_principal",
        actorId: "service:test",
        servicePrincipalId: "service:test",
        userId: null,
        credentialId: "credential:test",
        credentialKind: "service_principal",
        workspaceId: "workspace:test",
        displayName: "Test service",
        role: "admin",
        scopes: ["skills:amend"],
      },
      audit,
      fencingEpoch: 9,
      now: () => new Date("2026-08-30T00:00:00.000Z"),
    } as unknown as McpToolRuntime;
    const input = {
      skillId: "skill:test",
      baseVersionId: "skill-version:base",
      idempotencyKey: "amend-test-epoch",
      proposedBump: "patch",
      changes: [
        {
          operation: "replace",
          path: "SKILL.md",
          expectedSha256: "b".repeat(64),
          content: "# Updated",
          contentBase64: null,
        },
      ],
      learning: {},
      caller,
    } as unknown as SkillAmendInput;

    await skillAmend(runtime, input);

    expect(amend).toHaveBeenCalledWith(expect.objectContaining({ fencingEpoch: 9 }));
  });
});

describe("skill_amend receipt", () => {
  it.each([false, true])(
    "keeps the legacy fields when published is %s",
    async (published) => {
      const principal = {
        kind: "service",
        actorId: "test-key",
        servicePrincipalId: "test-key",
        workspaceId: "workspace:test",
        role: "editor",
        scopes: ["skills:amend"],
      } as const;
      resolveSkill
        .mockImplementationOnce(async (_runtime, execution) => {
          execution.setScope({ workspaceId: principal.workspaceId });
          return { id: "skill:test", principal };
        })
        .mockImplementationOnce(async (_runtime, execution) => {
          execution.setScope({ workspaceId: principal.workspaceId });
          return { id: "skill:test", principal };
        });
      const timestamp = "2026-12-29T00:00:00.000Z";
      const amend = vi.fn(async () => ({
        candidate: {
          id: "skill-version:test",
          revision: 2,
          semanticVersion: published ? "1.0.1" : null,
          digest: `sha256:${"a".repeat(64)}`,
          createdAt: timestamp,
          publishedAt: published ? timestamp : null,
        },
        review: { id: "review:test", status: published ? "approved" : "pending" },
        policyDecision: published
          ? { outcome: "auto_publish", reason: "trusted_rule_matched", matchedRule: 0 }
          : {
              outcome: "review_required",
              reason: "daily_limit_reached",
              matchedRule: null,
            },
        detail: {
          rule: published
            ? { source: "skill", index: 0 }
            : { source: "workspace", index: null },
          maxBump: "patch",
          limit: {
            scope: "workspace",
            used: 5,
            allowed: 5,
            resetsAt: "2026-12-30T00:00:00.000Z",
          },
        },
        reviewUrl: published
          ? null
          : "https://app.test.example/test-workspace/skills/test-skill/candidates/review%3Atest",
        autoPublished: published,
      }));
      const runtime = {
        origin: "https://request.test.example",
        services: { amendmentService: { amend } },
        identity: {
          kind: "service",
          actorType: "service_principal",
          actorId: "test-key",
          servicePrincipalId: "test-key",
          userId: null,
          credentialId: "test-key",
          credentialKind: "service_principal",
          workspaceId: principal.workspaceId,
          scopes: principal.scopes,
        },
        audit: { record: vi.fn(), recordBatch: vi.fn() },
        fencingEpoch: 1,
        now: () => new Date(timestamp),
      } as unknown as McpToolRuntime;
      const input = {
        skillId: "skill:test",
        baseVersionId: "skill-version:base",
        idempotencyKey: "test-amend-receipt",
        changes: [
          { operation: "add", path: "references/test-notes.md", content: "test text" },
        ],
        learning: {
          summary: "Update instructions",
          observation: "Original instructions need clarification.",
          rationale: "Preserve the intended flow.",
          confidence: "high",
          evidenceUnavailableReason: "Test",
          validationNotRunReason: "Test",
        },
        caller,
      };
      const legacy = await skillAmend(runtime, skillAmendInputSchema.parse(input));
      expect(legacy.isError).not.toBe(true);
      const legacyReceipt = skillAmendOutputSchema.parse(legacy.structuredContent);
      expect(Object.keys(legacyReceipt).sort()).toEqual([
        "autoPublished",
        "baseVersionId",
        "candidate",
        "policyDecision",
        "requestId",
        "review",
        "skillId",
      ]);
      const optedIn = await skillAmend(
        runtime,
        skillAmendInputSchema.parse({ ...input, includeResult: true }),
      );
      const receipt = skillAmendOutputSchema.parse(optedIn.structuredContent);
      expect(receipt.result).toEqual({
        outcome: published ? "published" : "waiting",
        message: `${published ? "Published as 1.0.1. " : ""}5 of 5 today for this skill, starts again 00:00 UTC`,
        versionId: "skill-version:test",
        semanticVersion: published ? "1.0.1" : null,
        reason: published ? "trusted_rule_matched" : "daily_limit_reached",
        rule: published
          ? { source: "skill", index: 0 }
          : { source: "workspace", index: null },
        limit: {
          scope: "workspace",
          used: 5,
          allowed: 5,
          resetsAt: "2026-12-30T00:00:00.000Z",
        },
        reviewUrl: published
          ? null
          : "https://app.test.example/test-workspace/skills/test-skill/candidates/review%3Atest",
      });
      expect(receipt.candidate).toEqual(legacyReceipt.candidate);
      expect(receipt.review).toEqual(legacyReceipt.review);
      expect(amend.mock.calls).toHaveLength(2);
      expect(amend).toHaveBeenLastCalledWith(
        expect.objectContaining({
          idempotencyKey: input.idempotencyKey,
          includeResult: true,
        }),
      );
    },
  );
});

describe("skill_amend argument rejection", () => {
  function reject(args: Record<string, unknown>) {
    const runtime = { requestId: "test-amend-rejection" };
    const result = rejectInvalidSkillAmend(runtime, args);
    expect(result.isError).toBe(true);
    const entry = result.content[0];
    if (entry?.type !== "text") throw new Error("Expected a tool error payload");
    return entry.text;
  }

  const base = {
    skillId: "skill:test",
    baseVersionId: "skill-version:test",
    idempotencyKey: "test-failed-amend",
    proposedBump: "patch",
    learning: {
      summary: "Test the change",
      observation: "The source can be clearer.",
      rationale: "Explain the source.",
      confidence: "high",
    },
    caller,
  };

  it("combines schema-level caller faults with the operation and learning faults", () => {
    const secret = "ghp_" + "test-fake-key-value";
    const payload = reject({
      ...base,
      changes: [{ operation: "add", path: `../${secret}` }],
      caller: { ...caller, agentName: false, [secret]: secret },
    });
    expect(payload).not.toContain(secret);
    const { error } = JSON.parse(payload);
    expect(error).toMatchObject({
      code: "SKILL_PATH_INVALID",
      details: { field: "changes[0].path", faultCount: 6 },
    });
    expect(
      JSON.parse(error.details.faults).map((entry: { field: string }) => entry.field),
    ).toEqual([
      "changes[0].path",
      "changes[0]",
      "learning.evidence",
      "learning.validation",
      "caller.agentName",
      "caller.[unknown]",
    ]);
  });

  it("keeps schema-only faults without expanding unrelated operation alternatives", () => {
    const payload = reject({
      ...base,
      changes: [
        {
          operation: "add",
          path: "references/test.md",
          content: "test",
          expectedSha256: false,
        },
      ],
    });
    const { error } = JSON.parse(payload);
    expect(error).toMatchObject({
      code: "VALIDATION_FAILED",
      message: "leave it out or send null for a new file",
      details: { field: "changes[0].expectedSha256", faultCount: 3 },
    });
  });
});

it("returns the four semantic faults through the registered MCP tool", async () => {
  const principal = {
    kind: "service",
    actorId: "test-key",
    servicePrincipalId: "test-key",
    workspaceId: "workspace:test",
    role: "editor",
    scopes: ["skills:amend"],
  } as const;
  resolveSkill.mockImplementationOnce(async (_runtime, execution) => {
    execution.setScope({ workspaceId: principal.workspaceId });
    return { id: "skill:test", principal };
  });
  const amend = vi.fn((options: Parameters<AmendmentService["amend"]>[0]) => {
    collectAmendmentInput(options);
    throw new Error("Expected the amendment to fail validation");
  });
  const runtime = {
    services: { database: { role: "combined" }, amendmentService: { amend } },
    identity: {
      kind: "service",
      actorType: "service_principal",
      actorId: "test-key",
      servicePrincipalId: "test-key",
      userId: null,
      credentialId: "test-key",
      credentialKind: "service_principal",
      workspaceId: principal.workspaceId,
      scopes: principal.scopes,
    },
    audit: { record: vi.fn(async () => undefined) },
  } as unknown as McpToolRuntime;
  const result = await skillplaneMcpDeclaration.registry.callTool(
    "skill_amend",
    {
      skillId: "skill:test",
      baseVersionId: "skill-version:test",
      idempotencyKey: "test-four-amendment-faults",
      changes: [{ operation: "add", path: "../test-file" }],
      learning: {
        summary: "Test the change",
        observation: "The source can be clearer.",
        rationale: "Explain the source.",
        confidence: "high",
      },
      caller,
    },
    runtime,
    {} as McpFnRequestExtra,
  );
  expect(result.isError).toBe(true);
  expect(amend).toHaveBeenCalledOnce();
  const entry = result.content[0];
  if (entry?.type !== "text") throw new Error("Expected a tool error payload");
  expect(JSON.parse(entry.text)).toMatchObject({
    error: {
      code: "SKILL_PATH_INVALID",
      details: { field: "changes[0].path", faultCount: 4 },
    },
  });
});
