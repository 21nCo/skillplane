import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  skillCandidatesWaitingOutputSchema,
  type SkillAmendOutput,
  type SkillCandidateWithdrawOutput,
} from "@skillplane/mcp-schema";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  parseStructured,
  parseToolError,
  startMcpTestEnvironment,
  TEST_CALLER,
  type ConnectedMcpClient,
  type McpTestEnvironment,
} from "../support/mcp-test-environment.js";

let environment: McpTestEnvironment;
let sender: ConnectedMcpClient;
let owner: ConnectedMcpClient;
let foreign: ConnectedMcpClient;

beforeAll(async () => {
  environment = await startMcpTestEnvironment("waiting-changes");
  sender = await environment.connect(environment.serviceToken);
  foreign = await environment.connect(environment.outsiderServiceToken);
  owner = await environment.connect(
    await environment.issueOAuthToken("skills:read skills:amend skills:publish"),
  );
}, 120_000);

afterAll(async () => {
  await environment?.close();
}, 30_000);

async function call(
  client: ConnectedMcpClient,
  name: string,
  arguments_: Record<string, unknown>,
) {
  return CallToolResultSchema.parse(
    await client.client.callTool({ name, arguments: arguments_ }),
  );
}

function waiting(client: ConnectedMcpClient, workspaceId: string, cursor?: string) {
  return call(client, "skill_candidates_waiting", {
    workspaceId,
    limit: 1,
    ...(cursor ? { cursor } : {}),
    caller: TEST_CALLER,
  });
}

async function amend(skillId: string, baseVersionId: string, idempotencyKey: string) {
  return parseStructured<SkillAmendOutput>(
    await call(sender, "skill_amend", {
      skillId,
      baseVersionId,
      proposedBump: "patch",
      idempotencyKey,
      changes: [
        {
          operation: "add",
          path: `references/${idempotencyKey}.md`,
          content: "Test evidence for a waiting change.",
        },
      ],
      learning: {
        summary: "Record test evidence",
        observation: "The expected instruction was missing.",
        rationale: "Document the expected test procedure.",
        confidence: "high",
        evidenceUnavailableReason: "Test source",
        validationNotRunReason: "Test run",
      },
      caller: TEST_CALLER,
    }),
  );
}

interface IssuedKey {
  credential: string;
  servicePrincipal: { id: string };
}

async function keyAction(path: string, name: string, body: object): Promise<IssuedKey> {
  const response = await environment.api.request(
    `/api/v1/workspaces/${environment.owner.workspaceId}/service-principals${path}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${environment.owner.sessionToken}`,
        "content-type": "application/json",
        "idempotency-key": name,
      },
      body: JSON.stringify(body),
    },
  );
  if (response.status !== (path ? 200 : 201)) {
    throw new Error(`Unexpected status for test key operation: ${response.status}`);
  }
  return ((await response.json()) as { data: IssuedKey }).data;
}

it("lists visible waiting reviews and withdraws only as the original sender, including after rotation", async () => {
  const { workspaceId } = environment.owner;
  const publicSkill = environment.skill;
  const privateSkill = environment.privateSkill;
  const first = await amend(
    publicSkill.skill.id,
    publicSkill.version.id,
    "test-mcp-waiting-public",
  );
  const second = await amend(
    privateSkill.skill.id,
    privateSkill.version.id,
    "test-mcp-waiting-private",
  );
  expect(first.review.status).toBe("pending");
  expect(second.review.status).toBe("pending");
  await environment.services.database.pool.query(
    `UPDATE amendment_reviews SET created_at = $2 WHERE id = $1`,
    [first.review.id, "2026-01-01T00:00:00.000001Z"],
  );
  const page = skillCandidatesWaitingOutputSchema.parse(
    parseStructured(await waiting(sender, workspaceId)),
  );
  expect(page).toMatchObject({
    total: 2,
    changes: [
      {
        reviewId: first.review.id,
        versionId: first.candidate.id,
        canPublish: false,
        sender: {
          actorType: "service_principal",
          name: expect.any(String),
          agent: expect.any(String),
        },
      },
    ],
  });
  expect(page.changes[0]?.reviewUrl).toContain(
    `/skills/${publicSkill.skill.slug}/candidates/${encodeURIComponent(first.review.id)}`,
  );
  expect(page.nextCursor).toEqual(expect.any(String));
  const page2 = skillCandidatesWaitingOutputSchema.parse(
    parseStructured(await waiting(sender, workspaceId, page.nextCursor ?? undefined)),
  );
  expect(page2).toMatchObject({
    total: 2,
    nextCursor: null,
    changes: [{ reviewId: second.review.id, skill: { id: privateSkill.skill.id } }],
  });
  expect(JSON.stringify(page)).not.toMatch(/decision_detail|"detail"/u);
  const ownerPage = skillCandidatesWaitingOutputSchema.parse(
    parseStructured(await waiting(owner, workspaceId)),
  );
  expect(ownerPage.changes[0]?.canPublish).toBe(true);
  const readOnlyOwner = await environment.connect(
    await environment.issueOAuthToken("skills:read"),
  );
  const readOnlyPage = skillCandidatesWaitingOutputSchema.parse(
    parseStructured(await waiting(readOnlyOwner, workspaceId)),
  );
  expect(readOnlyPage.total).toBe(ownerPage.total);
  expect(readOnlyPage.changes).toEqual(
    ownerPage.changes.map((change) => ({ ...change, canPublish: false })),
  );
  expect(
    parseToolError(await waiting(owner, workspaceId, page.nextCursor ?? undefined))
      .error.code,
  ).toBe("CURSOR_FILTER_MISMATCH");
  expect(parseToolError(await waiting(foreign, workspaceId)).error.code).toBe(
    "WORKSPACE_FORBIDDEN",
  );
  const foreignPage = skillCandidatesWaitingOutputSchema.parse(
    parseStructured(await waiting(foreign, environment.outsider.workspaceId)),
  );
  expect(foreignPage).toMatchObject({ changes: [], total: 0, nextCursor: null });

  const readOnly = await environment.connect(environment.skillsOnlyToken);
  expect(parseToolError(await waiting(readOnly, workspaceId)).error.code).toBe(
    "WORKSPACE_FORBIDDEN",
  );
  const other = await environment.connect(
    (
      await keyAction("", "test-other-waiting-key", {
        name: "Test other waiting key",
        role: "editor",
        scopes: ["skills:read", "skills:amend"],
      })
    ).credential,
  );
  const senderId = page.changes[0]?.sender.actorId;
  if (!senderId) throw new Error("Waiting change did not identify its sender");
  const arguments_ = {
    skill: { id: publicSkill.skill.id },
    reviewId: first.review.id,
    idempotencyKey: "test-withdraw-mcp",
    reason: "x".repeat(1979),
    caller: TEST_CALLER,
  };
  const withdraw = (client: ConnectedMcpClient, input = arguments_) =>
    call(client, "skill_candidate_withdraw", input);
  for (const caller of [other, owner]) {
    expect(parseToolError(await withdraw(caller)).error.code).toBe(
      "WORKSPACE_FORBIDDEN",
    );
  }
  const denied = await environment.rawMcp(environment.skillsOnlyToken, {
    jsonrpc: "2.0",
    id: "test-withdraw-scope",
    method: "tools/call",
    params: { name: "skill_candidate_withdraw", arguments: arguments_ },
  });
  expect(denied.status).toBe(403);
  expect(
    parseToolError(await withdraw(sender, { ...arguments_, reason: "x".repeat(1980) }))
      .error.code,
  ).toBe("MCPFN_INVALID_ARGUMENTS");
  const firstAnswer = parseStructured<SkillCandidateWithdrawOutput>(
    await withdraw(sender),
  );
  expect(firstAnswer.result).toMatchObject({
    review: {
      status: "rejected",
      decisionReason: `Withdrawn by sender: ${arguments_.reason}`,
    },
    candidate: { state: "rejected", semanticVersion: null },
  });
  expect(firstAnswer.result.review.decisionReason).toHaveLength(2000);
  expect(
    parseStructured<SkillCandidateWithdrawOutput>(await withdraw(sender)).result,
  ).toEqual(firstAnswer.result);

  const rotated = await keyAction(`/${senderId}/rotate`, "test-rotate-waiting-key", {});
  expect(rotated.servicePrincipal.id).toBe(senderId);
  const rotatedSender = await environment.connect(rotated.credential);
  const replay = parseStructured<SkillCandidateWithdrawOutput>(
    await withdraw(rotatedSender, {
      ...arguments_,
      idempotencyKey: "test-withdraw-new-idempotency-key",
      reason: "Use the first reason",
    }),
  );
  expect(replay.result).toEqual(firstAnswer.result);
  expect(JSON.stringify(replay)).not.toMatch(/decision_detail|"detail"|"withdrawn"/u);
  expect(
    (
      await environment.services.database.pool.query(
        `SELECT actor_id, actor_type, action FROM audit_events
      WHERE event_type = 'amendment.review.withdrawn' AND resource_id = $1`,
        [first.review.id],
      )
    ).rows,
  ).toEqual([
    { actor_id: senderId, actor_type: "service_principal", action: "skills:amend" },
  ]);
}, 30_000);
