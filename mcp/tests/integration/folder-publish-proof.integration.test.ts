import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApiServices, createApiApp, type ApiServices } from "@skillplane/api";
import { migrateDatabase, resolveTestDatabaseUrl } from "@skillplane/db";
import type { SkillRecord, SkillVersionRecord } from "@skillplane/domain";
import {
  createSkillBundleFixture,
  purgeTenantFixture,
  seedTenantFixture,
  TestObjectStorage,
  type TenantFixture,
} from "@skillplane/testing";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { amendSkillFolder } from "../../../packages/local-runtime/src/amend-folder.js";
import {
  CloudWorkspaceProvider,
  McpTransport,
} from "../../../packages/local-runtime/src/cloud-provider.js";
import {
  FETCH_NOTE,
  fetchSkillFolder,
} from "../../../packages/local-runtime/src/fetch-folder.js";
import { createMcpApp } from "../../src/index.js";

const issuer = "https://app.test.example";
const endpoint = "https://mcp.test.example/mcp";
const suffix = `test-folder-proof-${crypto.randomUUID().slice(0, 8)}`;
const slug = "test-folder-proof";
let databaseUrl: string;
let owner: TenantFixture;
let services: ApiServices;
let api: ReturnType<typeof createApiApp>;
let mcp: ReturnType<typeof createMcpApp>;

beforeAll(async () => {
  databaseUrl = await resolveTestDatabaseUrl();
  await migrateDatabase(databaseUrl);
  owner = await seedTenantFixture(databaseUrl, suffix);
  services = await buildApiServices({
    RUNTIME_ENV: "local",
    DATABASE_ADAPTER: "postgres",
    AUTH_MODE: "disabled",
    DATABASE_URL: databaseUrl,
    SKILL_BUNDLES: new TestObjectStorage(),
    OAUTH_ISSUER: issuer,
    OAUTH_RESOURCE: endpoint,
  });
  const getServices = () => Promise.resolve(services);
  api = createApiApp({ getServices });
  mcp = createMcpApp({ getServices });
}, 120_000);

afterAll(async () => {
  await services?.datafn.close();
  await services?.email?.close();
  await services?.database.close();
  if (owner) await purgeTenantFixture(databaseUrl, suffix);
}, 30_000);

async function rest<T>(
  path: string,
  key: string,
  body: object,
  { method = "POST", token = owner.sessionToken, status = 201 } = {},
): Promise<T> {
  const response = await api.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "x-skillplane-workspace-id": owner.workspaceId,
      "idempotency-key": key,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  expect(response.status, `${method} ${path}`).toBe(status);
  return ((await response.json()) as { data: T }).data;
}

function workspaceLimit(recordedAt: Date) {
  const midnight = new Date(recordedAt);
  midnight.setUTCHours(24, 0, 0, 0);
  return { scope: "workspace", used: 1, allowed: 1, resetsAt: midnight.toISOString() };
}

it("publishes one folder amendment, queues and replays the next, and fetches the published version", async ({
  onTestFinished,
}) => {
  const markdown = "# Test folder proof\n\nRead the references.\n";
  const deletedPath = "references/test-deleted.md";
  const bundle = await createSkillBundleFixture({
    name: "Test folder proof",
    slug,
    description: "Test folder publishing.",
    tags: [],
    skillMarkdown: markdown,
    files: {
      [deletedPath]: "Test removable reference.\n",
      "references/test-retained.md": "Test retained reference.\n",
    },
  });
  const {
    skill: { id: skillId },
    version,
  } = await rest<{
    skill: Pick<SkillRecord, "id">;
    version: Pick<SkillVersionRecord, "id" | "digest" | "manifest">;
  }>(`/api/v1/workspaces/${owner.workspaceId}/skills`, "test-create-skill", {
    bundleBase64: Buffer.from(bundle).toString("base64"),
    visibility: "workspace",
  });
  const db = services.database.pool;
  const { credential, servicePrincipal } = await rest<{
    credential: string;
    servicePrincipal: { id: string };
  }>(`/api/v1/workspaces/${owner.workspaceId}/service-principals`, "test-folder-key", {
    name: "Test folder key",
    role: "editor",
    scopes: ["skills:read", "skills:amend"],
    delegatedUserId: owner.userId,
  });
  await rest(
    `/api/v1/skills/${skillId}/amendment-policy`,
    "test-folder-policy",
    {
      policy: {
        mode: "trusted_auto_publish",
        rules: [
          {
            credentialId: servicePrincipal.id,
            requiredScopes: ["skills:amend"],
            maxBump: "minor",
            allowedContextIds: [],
            dailyLimit: 5,
          },
        ],
      },
    },
    { method: "PUT", status: 200 },
  );
  await db.query(
    `INSERT INTO workspace_publishing_rules
       (workspace_id, credential_ids, max_bump, daily_limit, new_skill_policy, updated_at, updated_by)
     VALUES ($1, $2, 'minor', 1, '{"mode":"review_required"}', now(), $3)`,
    [owner.workspaceId, [servicePrincipal.id], owner.userId],
  );
  const {
    rows: [workspaceRow],
  } = await services.controlDatabase.pool.query<{ slug: string }>(
    "SELECT slug FROM workspaces WHERE id = $1",
    [owner.workspaceId],
  );
  if (!workspaceRow) throw new Error("Test workspace is missing");
  const reviewUrl = (id: string) =>
    `${issuer}/${workspaceRow.slug}/skills/${slug}/candidates/${encodeURIComponent(id)}`;

  const workspace = {
    provider: "cloud" as const,
    profile: "test-folder",
    endpoint,
    id: owner.workspaceId,
  };
  const mcpOrigin = new URL(endpoint).origin;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== mcpOrigin)
      throw new Error("Unexpected fetch origin");
    return mcp.fetch(request);
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const provider = new CloudWorkspaceProvider(
    workspace,
    new McpTransport(endpoint, () => Promise.resolve(credential)),
  );
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "skillplane-folder-proof-")),
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "initial");
  const notePath = join(dir, FETCH_NOTE);
  const initial = await fetchSkillFolder({ provider, name: slug, dir });
  expect(initial).toEqual({
    skillId,
    slug,
    workspace,
    dir,
    versionId: version.id,
    semanticVersion: "1.0.0",
    digest: version.digest,
    files: version.manifest.files.map(({ path, sha256 }) => ({ path, sha256 })),
  });
  expect(JSON.parse(await readFile(notePath, "utf8"))).toEqual(initial);
  for (const { path, sha256 } of initial.files) {
    expect(
      createHash("sha256")
        .update(await readFile(join(dir, path)))
        .digest("hex"),
    ).toBe(sha256);
  }

  const readState = async () =>
    (
      await db.query<{
        head: string;
        version_id: string;
        base_version_id: string | null;
        semantic_version: string | null;
        version_status: string;
        review_id: string | null;
        review_status: string | null;
        decision_detail: unknown;
        created_at: Date;
      }>(
        `SELECT s.current_published_version_id AS head, v.id AS version_id,
            v.base_version_id, v.semantic_version, v.status AS version_status, v.created_at,
            r.id AS review_id, r.status AS review_status, r.decision_detail
       FROM skills s JOIN skill_versions v ON v.skill_id = s.id
       LEFT JOIN amendment_reviews r ON r.proposed_version_id = v.id
      WHERE s.id = $1 ORDER BY v.revision, r.id`,
        [skillId],
      )
    ).rows;
  const before = await readState();
  const amend = vi.spyOn(provider, "amend");
  const runAmend = async (summary: string) => {
    amend.mockClear();
    const output: string[] = [];
    await amendSkillFolder({
      dir,
      workspace,
      connect: () => provider,
      summary,
      why: "Exercise the test workspace publishing limit.",
      step: "minor",
      report: (line) => output.push(line),
    });
    expect(amend).toHaveBeenCalledTimes(1);
    const [receipt] = amend.mock.settledResults;
    if (receipt?.type !== "fulfilled") throw new Error("Missing MCP amendment answer");
    return { ...receipt.value, output };
  };

  const changed = `${markdown}\nCheck the published folder.\n`;
  const added = "# Test added reference\n";
  const addedPath = "references/test-added.md";
  await writeFile(join(dir, "SKILL.md"), changed);
  await writeFile(join(dir, addedPath), added);
  await rm(join(dir, deletedPath));
  const published = await runAmend("Test the permitted publish");
  const afterPublish = await readState();
  expect(afterPublish).toHaveLength(before.length + 1);
  const publishedRow = afterPublish.at(-1);
  if (!publishedRow) throw new Error("Published amendment is missing");
  const publishedId = published.candidate.id;
  const publishedLimit = workspaceLimit(publishedRow.created_at);
  expect(published.result).toMatchObject({
    outcome: "published",
    versionId: publishedId,
    semanticVersion: "1.1.0",
    limit: publishedLimit,
    reviewUrl: null,
  });
  expect(published.output).toContain(
    "Published as 1.1.0. 1 of 1 today for this skill, starts again 00:00 UTC",
  );
  expect(publishedRow).toMatchObject({
    head: publishedId,
    version_id: publishedId,
    base_version_id: initial.versionId,
    semantic_version: "1.1.0",
    version_status: "published",
    review_id: published.review.id,
    review_status: "approved",
    decision_detail: {
      rule: { source: "skill", index: 0 },
      maxBump: "minor",
      limit: publishedLimit,
    },
  });
  expect(JSON.parse(await readFile(notePath, "utf8"))).toMatchObject({
    versionId: publishedId,
  });

  await writeFile(join(dir, "SKILL.md"), `${changed}\nThis edit waits for review.\n`);
  const waitingSummary = "Test the exhausted workspace limit";
  const waiting = await runAmend(waitingSummary);
  const afterWait = await readState();
  expect(afterWait).toHaveLength(afterPublish.length + 1);
  const pendingRow = afterWait.at(-1);
  if (!pendingRow) throw new Error("Waiting amendment is missing");
  const waitingLimit = workspaceLimit(pendingRow.created_at);
  expect(waiting.result).toMatchObject({
    outcome: "waiting",
    versionId: waiting.candidate.id,
    semanticVersion: null,
    reason: "daily_limit_reached",
    rule: { source: "workspace", index: null },
    limit: waitingLimit,
    reviewUrl: reviewUrl(waiting.review.id),
  });
  expect(waiting.output).toContain(reviewUrl(waiting.review.id));
  expect(pendingRow).toMatchObject({
    head: publishedId,
    version_id: waiting.candidate.id,
    base_version_id: publishedId,
    semantic_version: null,
    version_status: "pending_review",
    review_id: waiting.review.id,
    review_status: "pending",
    decision_detail: {
      rule: { source: "workspace", index: null },
      maxBump: "minor",
      limit: waitingLimit,
    },
  });

  const replay = await runAmend(waitingSummary);
  expect(replay.candidate.id).toBe(waiting.candidate.id);
  expect(replay.review.id).toBe(waiting.review.id);
  expect(replay.result).toEqual(waiting.result);
  expect(await readState()).toEqual(afterWait);

  const body = {
    baseVersionId: publishedId,
    proposedBump: "minor",
    changes: [
      {
        operation: "add",
        path: "references/test-rest.md",
        content: "Test REST edit.\n",
      },
    ],
    learning: {
      summary: "Test the REST receipt",
      observation: "Compare the two response shapes.",
      rationale: "The receipt is opt-in.",
      confidence: "high",
      evidenceUnavailableReason: "Test source",
      validationNotRunReason: "Test run",
    },
    caller: {
      agent: "test-agent",
      model: "test-model",
      client: "test-client",
      runId: "test-run",
    },
  };
  const amendPath = `/api/v1/skills/${skillId}/amendments`;
  const options = { token: credential };
  const { result, ...restLegacy } = await rest<Record<string, unknown>>(
    amendPath,
    "test-rest-amend",
    { ...body, includeResult: true },
    options,
  );
  expect(result).toMatchObject({ outcome: "waiting", reason: "daily_limit_reached" });
  const legacy = await rest<Record<string, unknown>>(
    amendPath,
    "test-rest-amend",
    body,
    options,
  );
  expect(Object.keys(legacy).sort()).toEqual([
    "autoPublished",
    "candidate",
    "policyDecision",
    "review",
  ]);
  expect(restLegacy).toEqual(legacy);

  const nextDir = join(root, "published");
  const fetched = await fetchSkillFolder({ provider, name: slug, dir: nextDir });
  expect(fetched).toMatchObject({ versionId: publishedId, semanticVersion: "1.1.0" });
  expect(await readFile(join(nextDir, "SKILL.md"), "utf8")).toBe(changed);
  expect(await readFile(join(nextDir, addedPath), "utf8")).toBe(added);
  await expect(readFile(join(nextDir, deletedPath))).rejects.toMatchObject({
    code: "ENOENT",
  });
}, 60_000);
