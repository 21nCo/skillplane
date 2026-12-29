import type { RuntimeBindings } from "@skillplane/config";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  SERVICE_PRINCIPAL_SCOPES,
  type ServicePrincipalScope,
} from "@skillplane/domain";
import type { SkillAmendmentPolicyOutput } from "@skillplane/mcp-schema";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createRoutedMcpApplication } from "../../src/workspace-routing.js";
import { gatewayBindings } from "../support/client-profile-contract.js";
import {
  parseStructured,
  parseToolError,
  startMcpTestEnvironment,
  TEST_CALLER,
  TEST_MCP_RESOURCE,
  type McpTestEnvironment,
} from "../support/mcp-test-environment.js";

interface Issued {
  credential: string;
  servicePrincipal: { id: string };
}

let environment: McpTestEnvironment;
let viewer: Issued;
let allScopes: Issued;
let otherScopes: Issued;

async function issue(
  name: string,
  role: "viewer" | "admin",
  scopes: readonly ServicePrincipalScope[],
) {
  const response = await environment.api.request(
    `/api/v1/workspaces/${environment.owner.workspaceId}/service-principals`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${environment.owner.sessionToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name, role, scopes }),
    },
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as { data: Issued }).data;
}

beforeAll(async () => {
  environment = await startMcpTestEnvironment("agent-policy");
  viewer = await issue("test-policy-only", "viewer", ["skills:policy"]);
  allScopes = await issue("test-policy-all", "admin", SERVICE_PRINCIPAL_SCOPES);
  otherScopes = await issue(
    "test-policy-other",
    "admin",
    SERVICE_PRINCIPAL_SCOPES.filter((scope) => scope !== "skills:policy"),
  );
  const response = await environment.api.request(
    `/api/v1/workspaces/${environment.owner.workspaceId}/publishing-rule`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${environment.owner.sessionToken}`,
        "content-type": "application/json",
        "idempotency-key": "test-mcp-policy-frame",
      },
      body: JSON.stringify({
        expectedUpdatedAt: null,
        rule: {
          credentialIds: [viewer.servicePrincipal.id, allScopes.servicePrincipal.id],
          maxBump: "minor",
          dailyLimit: 20,
          newSkillPolicy: { mode: "review_required" },
        },
      }),
    },
  );
  expect(response.status).toBe(200);
}, 120_000);

afterAll(async () => {
  await environment?.close();
}, 30_000);

function rpc<Arguments extends object>(
  name: string,
  id: string,
  arguments_: Arguments,
) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: arguments_ },
  };
}

function policy(key: Issued, dailyLimit = 5) {
  return {
    mode: "trusted_auto_publish",
    rules: [
      {
        credentialId: key.servicePrincipal.id,
        requiredScopes: ["skills:amend"],
        maxBump: "minor",
        allowedContextIds: [],
        dailyLimit,
      },
    ],
  };
}

async function updateCall(
  id: string,
  key: Issued,
  options: {
    skill?: McpTestEnvironment["skill"]["skill"];
    includeEffective?: true;
    dailyLimit?: number;
    slugSelector?: boolean;
  } = {},
) {
  const skill = options.skill ?? environment.skill.skill;
  const row = await environment.services.database.pool.query<{ updated_at: Date }>(
    "SELECT updated_at FROM skills WHERE id = $1",
    [skill.id],
  );
  const current = row.rows[0];
  if (!current) throw new Error("Skill fixture is missing");
  const args = {
    skill: options.slugSelector
      ? {
          workspaceSlug: `workspace-${environment.owner.workspaceId.slice("workspace:".length)}`,
          skillSlug: skill.slug,
        }
      : { id: skill.id },
    policy: policy(key, options.dailyLimit),
    expectedUpdatedAt: current.updated_at.toISOString(),
    idempotencyKey: id,
    caller: TEST_CALLER,
    ...(options.includeEffective === true ? { includeEffective: true } : {}),
  };
  return rpc("skill_amendment_policy_update", id, args);
}

interface ToolEnvelope {
  id: string;
  result: CallToolResult;
}

async function result(response: Response) {
  expect(response.status).toBe(200);
  return ((await response.json()) as ToolEnvelope).result;
}

it("gives a viewer's policy-only key a committed timestamp and the legacy MCP shape", async () => {
  const update = await updateCall("test-mcp-viewer-update", viewer);
  const first = await result(await environment.rawMcp(viewer.credential, update));
  const output = parseStructured<SkillAmendmentPolicyOutput>(first);
  expect(JSON.stringify(output)).toBe(
    JSON.stringify({
      requestId: output.requestId,
      skillId: environment.skill.skill.id,
      skillUpdatedAt: output.skillUpdatedAt,
      policy: policy(viewer),
    }),
  );
  expect(output.skillUpdatedAt > update.params.arguments.expectedUpdatedAt).toBe(true);

  const stale = await result(
    await environment.rawMcp(viewer.credential, {
      ...update,
      params: {
        ...update.params,
        arguments: {
          ...update.params.arguments,
          idempotencyKey: "test-mcp-stale-policy",
        },
      },
    }),
  );
  expect(parseToolError(stale).error.code).toBe("SKILL_METADATA_CONFLICT");

  const edit = await updateCall("test-mcp-viewer-edit", viewer, {
    includeEffective: true,
    dailyLimit: 3,
  });
  expect(
    parseStructured<SkillAmendmentPolicyOutput>(
      await result(await environment.rawMcp(viewer.credential, edit)),
    ),
  ).toMatchObject({
    policy: policy(viewer, 3),
    effectivePolicy: policy(viewer, 3),
    workspaceRule: {
      credentialIds: [viewer.servicePrincipal.id, allScopes.servicePrincipal.id],
      maxBump: "minor",
      dailyLimit: 20,
    },
  });

  const replayed = parseStructured<SkillAmendmentPolicyOutput>(
    await result(await environment.rawMcp(viewer.credential, update)),
  );
  expect(replayed.skillUpdatedAt).toBe(output.skillUpdatedAt);
  expect(replayed.policy).toEqual(output.policy);

  const read = rpc("skill_amendment_policy_get", "test-mcp-read", {
    skill: { id: environment.skill.skill.id },
    caller: TEST_CALLER,
  });
  const forbidden = await environment.rawMcp(viewer.credential, read);
  expect(forbidden.status).toBe(403);
  expect(forbidden.headers.get("www-authenticate")).toContain('scope="skills:read"');
  const old = parseStructured<SkillAmendmentPolicyOutput>(
    await result(await environment.rawMcp(allScopes.credential, read)),
  );
  expect(JSON.stringify(old)).toBe(
    JSON.stringify({
      requestId: old.requestId,
      skillId: old.skillId,
      skillUpdatedAt: old.skillUpdatedAt,
      policy: policy(viewer, 3),
    }),
  );
  const explained = parseStructured<SkillAmendmentPolicyOutput>(
    await result(
      await environment.rawMcp(allScopes.credential, {
        ...read,
        params: {
          ...read.params,
          arguments: { ...read.params.arguments, includeEffective: true },
        },
      }),
    ),
  );
  expect(explained.effectivePolicy).toEqual(policy(viewer, 3));
  expect(explained.workspaceRule?.dailyLimit).toBe(20);
});

it("refuses a wish outside the frame with the values a key may set", async () => {
  const wish = await updateCall("test-mcp-outside-frame", viewer, { dailyLimit: 21 });
  const refused = parseToolError(
    await result(await environment.rawMcp(viewer.credential, wish)),
  );
  expect(refused.error).toMatchObject({
    code: "AMENDMENT_POLICY_DENIED",
    retryable: false,
    details: {
      allowedMaxBump: "minor",
      allowedDailyLimit: 20,
      allowedCredentialId: viewer.servicePrincipal.id,
    },
  });
});

it("requires all bearer scopes for a batch and keeps publishing tools person-only", async () => {
  const update = await updateCall("test-mcp-batch-update", allScopes);
  const read = rpc("skill_amendment_policy_get", "test-mcp-batch-read", {
    skill: { id: environment.privateSkill.skill.id },
    caller: TEST_CALLER,
  });
  const missing = await environment.rawMcp(otherScopes.credential, [read, update]);
  expect(missing.status).toBe(403);
  expect(missing.headers.get("www-authenticate")).toContain(
    'scope="skills:policy skills:read"',
  );
  const batch = await environment.rawMcp(allScopes.credential, [read, update]);
  expect(batch.status).toBe(200);
  const messages = (await batch.json()) as ToolEnvelope[];
  expect(messages).toHaveLength(2);
  const updated = messages.find((message) => message.id === update.id);
  if (!updated) throw new Error("Policy mutation did not return a result");
  expect(
    parseStructured<SkillAmendmentPolicyOutput>(updated.result).policy,
  ).toMatchObject({
    rules: expect.arrayContaining(policy(allScopes).rules),
  });
  for (const name of [
    "skill_candidate_approve",
    "skill_candidate_reject",
    "skill_version_lifecycle_update",
  ]) {
    const denied = await environment.rawMcp(
      allScopes.credential,
      rpc(name, `test-mcp-denied-${name}`, {
        skill: { id: environment.skill.skill.id },
        reviewId: "amendment-review:test-denied",
        versionId: environment.skill.version.id,
        caller: TEST_CALLER,
      }),
    );
    expect(denied.status).toBe(403);
    expect(denied.headers.get("www-authenticate")).toContain('scope="skills:publish"');
  }
});

it("uses the same access-key scope at the gateway and on forwarded requests", async () => {
  const workspaceId = environment.owner.workspaceId;
  await environment.services.controlDatabase.pool.query(
    "INSERT INTO workspace_regions (region_id) VALUES ('in-south') ON CONFLICT DO NOTHING",
  );
  await environment.services.controlDatabase.pool.query(
    `INSERT INTO workspace_placements (workspace_id, region_id, epoch, state)
     VALUES ($1, 'in-south', 1, 'active')
     ON CONFLICT (workspace_id) DO UPDATE SET region_id = EXCLUDED.region_id`,
    [workspaceId],
  );
  const getServices = async () => environment.services;
  const routed = createRoutedMcpApplication({
    local: environment.app,
    services: getServices,
  });
  const update = await updateCall("test-mcp-forwarded-policy", viewer, {
    skill: environment.privateSkill.skill,
    slugSelector: true,
  });
  let forwarded = 0;
  const bindings: RuntimeBindings = {
    ...gatewayBindings(async (request) => {
      forwarded += 1;
      expect(request.headers.get("x-skillplane-routed-workspace-id")).toBe(workspaceId);
      return routed.fetch(request, {
        ...bindings,
        SKILLPLANE_ROLE: "cell",
        SKILLPLANE_REGION_ID: "in-south",
        CELL_HYPERDRIVE: { connectionString: environment.databaseUrl },
        CELL_SKILL_BUNDLES: environment.storage,
      });
    }),
    CONTROL_HYPERDRIVE: { connectionString: environment.databaseUrl },
  };
  const send = (token: string) =>
    routed.fetch(
      new Request(TEST_MCP_RESOURCE, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(update),
      }),
      bindings,
    );

  const denied = await send(otherScopes.credential);
  expect(denied.status).toBe(403);
  expect(denied.headers.get("www-authenticate")).toContain('scope="skills:policy"');
  expect(forwarded).toBe(0);
  const updated = parseStructured<SkillAmendmentPolicyOutput>(
    await result(await send(viewer.credential)),
  );
  expect(forwarded).toBe(1);
  expect(updated.policy).toEqual(policy(viewer));
});
