import { buildApiServices, createApiApp, type ApiServices } from "../../src/index.js";
import { ENTRY_FROM_HEADER, SIGNUP_FROM_HEADER } from "@skillplane/auth/session";
import { migrateDatabase, resolveTestDatabaseUrl } from "@skillplane/db";
import {
  purgeTenantFixture,
  seedTenantFixture,
  TestObjectStorage,
  type TenantFixture,
} from "@skillplane/testing";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

let databaseUrl: string;
let services: ApiServices;
let owner: TenantFixture;
let recipient: TenantFixture;
let outsider: TenantFixture;
let app: ReturnType<typeof createApiApp>;
const messages: unknown[] = [];
const committedAnalyticsWorkspaces: string[] = [];
const posthog = {
  capture: vi.fn<(event: { groups?: { workspace?: string } }) => void>(),
  shutdown: vi.fn(async () => {
    const workspaceId = posthog.capture.mock.lastCall?.[0].groups?.workspace;
    const committed = await services.database.pool.query<{ id: string }>(
      "SELECT id FROM workspaces WHERE id = $1",
      [workspaceId],
    );
    if (committed.rows[0]) committedAnalyticsWorkspaces.push(committed.rows[0].id);
  }),
};
const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const ownerSuffix = `tenancy-owner-${suffix}`;
const recipientSuffix = `tenancy-recipient-${suffix}`;
const outsiderSuffix = `tenancy-outsider-${suffix}`;

function headers(fixture: TenantFixture, workspaceId?: string): Record<string, string> {
  return {
    authorization: `Bearer ${fixture.sessionToken}`,
    ...(workspaceId ? { "x-skillplane-workspace-id": workspaceId } : {}),
  };
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

beforeAll(async () => {
  databaseUrl = await resolveTestDatabaseUrl();
  await migrateDatabase(databaseUrl);
  owner = await seedTenantFixture(databaseUrl, ownerSuffix);
  recipient = await seedTenantFixture(databaseUrl, recipientSuffix);
  outsider = await seedTenantFixture(databaseUrl, outsiderSuffix);
  services = await buildApiServices({
    RUNTIME_ENV: "local",
    DATABASE_ADAPTER: "postgres",
    AUTH_MODE: "otp",
    DATABASE_URL: databaseUrl,
    SKILL_BUNDLES: new TestObjectStorage(),
    EMAIL_PROVIDER: "cloudflare-email",
    AUTHFN_SECRET: "tenancy-integration-authfn-secret-32-characters",
    TURNSTILE_SECRET_KEY: "tenancy-integration-turnstile-secret-value",
    TURNSTILE_ALLOWED_HOSTNAMES: "localhost",
    PUBLIC_TURNSTILE_SITE_KEY: "tenancy-integration-site-key",
    SKILLPLANE_OTP_FROM: "Skillplane Local <no-reply@auth-dev.skillplane.dev>",
    SEND_EMAIL: {
      send(message) {
        messages.push(message);
        return Promise.resolve({ messageId: `cf_tenancy_${messages.length}` });
      },
    },
  });
  app = createApiApp({
    requestId: () => "req_tenancy",
    getServices: async () => services,
    createPostHog: () => ({ ...posthog }),
  });
});

afterAll(async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const users = [owner.userId, recipient.userId, outsider.userId];
    await pool.query(
      "DELETE FROM workspaces WHERE personal_owner_user_id = ANY($1::text[])",
      [users],
    );
  } finally {
    await pool.end();
  }
  await services.datafn.close();
  await services.email?.close();
  await services.database.close();
  await purgeTenantFixture(databaseUrl, ownerSuffix);
  await purgeTenantFixture(databaseUrl, recipientSuffix);
  await purgeTenantFixture(databaseUrl, outsiderSuffix);
});

describe("tenancy integration", () => {
  let organizationId: string;
  let invitationToken: string;
  let serviceCredential: string;
  let servicePrincipalId: string;
  let serviceAuthFnKeyId: string;

  it("keeps the winning attribution under concurrent first requests", async () => {
    const sources = ["hero-b", "nav-none"] as const;
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        app.request("/api/v1/workspaces", {
          headers: {
            ...headers(owner),
            [SIGNUP_FROM_HEADER]: index % 2 === 0 ? sources[0] : sources[1],
          },
        }),
      ),
    );
    expect(responses.every((response) => response.status === 200)).toBe(true);
    const workspaces = await services.database.pool.query<{
      id: string;
      signup_from: string;
    }>(
      `SELECT id, signup_from
         FROM workspaces
        WHERE kind = 'personal' AND personal_owner_user_id = $1`,
      [owner.userId],
    );
    expect(workspaces.rows).toHaveLength(1);
    const workspaceId = workspaces.rows[0]?.id;
    const signupFrom = workspaces.rows[0]?.signup_from;
    expect(sources).toContain(signupFrom);
    expect(posthog.capture.mock.calls.flat()).toEqual([
      {
        distinctId: owner.userId,
        event: "account_created",
        groups: { workspace: workspaceId },
        properties: { workspaceId, signup_from: signupFrom },
      },
      {
        distinctId: owner.userId,
        event: "workspace_created",
        groups: { workspace: workspaceId },
        properties: { workspaceId, kind: "personal", signup_from: signupFrom },
      },
    ]);
    await Promise.all(posthog.shutdown.mock.results.map(({ value }) => value));
    expect(committedAnalyticsWorkspaces).toEqual([workspaceId]);

    const listing = await app.request("/api/v1/workspaces", {
      headers: { ...headers(owner), [SIGNUP_FROM_HEADER]: "pricing-pro-none" },
    });
    const listingBody = await json<{
      data: {
        regions: readonly { id: string; name: string }[];
        recommendedRegionId: string;
      };
    }>(listing);
    expect(listingBody.data.regions).toEqual([{ id: "legacy", name: "Local" }]);
    expect(listingBody.data.recommendedRegionId).toBe("legacy");
    expect(JSON.stringify(listingBody)).not.toContain("signup_from");
    const afterReturn = await services.database.pool.query<{ signup_from: string }>(
      "SELECT signup_from FROM workspaces WHERE id = $1",
      [workspaceId],
    );
    expect(afterReturn.rows).toEqual([{ signup_from: signupFrom }]);
    expect(posthog.capture).toHaveBeenCalledTimes(2);
  });

  it("omits missing and invalid attribution from storage, analytics and logs", async () => {
    posthog.capture.mockClear();
    const logs = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "info"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "error"),
    ];
    const invalid = "invalid-attribution@example.test";
    try {
      const missing = await app.request("/api/v1/workspaces", {
        headers: headers(recipient),
      });
      const malformed = await app.request("/api/v1/workspaces", {
        headers: { ...headers(outsider), [SIGNUP_FROM_HEADER]: invalid },
      });
      expect([missing.status, malformed.status]).toEqual([200, 200]);

      const { rows } = await services.database.pool.query<{
        id: string;
        signup_from: null;
      }>(
        "SELECT id, signup_from FROM workspaces WHERE personal_owner_user_id = ANY($1::text[])",
        [[recipient.userId, outsider.userId]],
      );
      expect(rows.map(({ signup_from }) => signup_from)).toEqual([null, null]);
      const events = posthog.capture.mock.calls.flat();
      expect(events).toHaveLength(4);
      await Promise.all(posthog.shutdown.mock.results.map(({ value }) => value));
      const emitted = JSON.stringify({
        events,
        logs: logs.flatMap((log) => log.mock.calls),
      });
      expect(JSON.stringify(events)).not.toContain("signup_from");
      expect(emitted).not.toContain(invalid);
      expect(emitted).not.toContain(`${recipientSuffix}@example.test`);
      expect(emitted).not.toContain(`${outsiderSuffix}@example.test`);
    } finally {
      logs.forEach((log) => log.mockRestore());
    }
  });

  it("requires an explicit available region for organization workspaces", async () => {
    for (const regionId of [undefined, "not-a-region"]) {
      const response = await app.request("/api/v1/workspaces", {
        method: "POST",
        headers: {
          ...headers(owner),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: `Rejected ${suffix}`,
          slug: `rejected-${suffix}`,
          ...(regionId ? { regionId } : {}),
        }),
      });
      expect(response.status).toBe(400);
      await expect(response.text()).resolves.toContain(
        "Select an available workspace region",
      );
    }
  });

  it("creates an organization and preserves the final-owner invariant", async () => {
    posthog.capture.mockClear();
    const createOrganization = () =>
      app.request("/api/v1/workspaces", {
        method: "POST",
        headers: {
          ...headers(owner),
          "content-type": "application/json",
          [SIGNUP_FROM_HEADER]: "hero-b",
        },
        body: JSON.stringify({
          name: `Tenancy ${suffix}`,
          slug: `tenancy-${suffix}`,
          regionId: "legacy",
        }),
      });
    const created = await createOrganization();
    expect(created.status).toBe(201);
    const body = await json<{
      data: { workspace: { id: string; role: string } };
    }>(created);
    organizationId = body.data.workspace.id;
    expect(body.data.workspace.role).toBe("owner");
    const placement = await services.controlDatabase.pool.query<{
      region_id: string;
      epoch: string;
      state: string;
    }>(
      `SELECT region_id, epoch, state
         FROM workspace_placements
        WHERE workspace_id = $1`,
      [organizationId],
    );
    expect(placement.rows[0]).toMatchObject({
      region_id: "legacy",
      epoch: "1",
      state: "active",
    });
    const organization = await services.database.pool.query<{ signup_from: null }>(
      "SELECT signup_from FROM workspaces WHERE id = $1",
      [organizationId],
    );
    expect(organization.rows).toEqual([{ signup_from: null }]);
    expect((await createOrganization()).status).toBe(409);
    expect(posthog.capture.mock.calls.flat()).toEqual([
      {
        distinctId: owner.userId,
        event: "workspace_created",
        groups: { workspace: organizationId },
        properties: { workspaceId: organizationId, kind: "organization" },
      },
    ]);
    await Promise.all(posthog.shutdown.mock.results.map(({ value }) => value));
    expect(committedAnalyticsWorkspaces.at(-1)).toBe(organizationId);

    const removal = await app.request(
      `/api/v1/workspaces/${organizationId}/members/${owner.userId}`,
      {
        method: "DELETE",
        headers: headers(owner),
      },
    );
    expect(removal.status).toBe(403);
    expect(await removal.text()).toContain("WORKSPACE_FORBIDDEN");
    const membership = await services.database.pool.query(
      `SELECT 1 FROM workspace_memberships
        WHERE workspace_id = $1 AND user_id = $2 AND role = 'owner'`,
      [organizationId, owner.userId],
    );
    expect(membership.rowCount).toBe(1);
  });

  it("updates projected public URLs atomically with the workspace slug", async () => {
    const projectedSkillId = `skill:workspace-slug-${suffix}`;
    const projectedVersionId = `skill-version:workspace-slug-${suffix}`;
    await services.controlDatabase.pool.query(
      `INSERT INTO public_skill_projections
         (workspace_id, workspace_slug, skill_id, skill_slug, version_id,
          semantic_version, digest, object_key, document, search_text)
       VALUES ($1, $2, $3, $4, $5, '1.0.0', $6, $7, '{}'::jsonb, '')`,
      [
        organizationId,
        `tenancy-${suffix}`,
        projectedSkillId,
        `workspace-slug-${suffix}`,
        projectedVersionId,
        `sha256:${"a".repeat(64)}`,
        `public/${projectedVersionId}.zip`,
      ],
    );
    const nextSlug = `tenancy-renamed-${suffix}`;
    const response = await app.request(`/api/v1/workspaces/${organizationId}`, {
      method: "PATCH",
      headers: {
        ...headers(owner),
        "content-type": "application/json",
      },
      body: JSON.stringify({ slug: nextSlug }),
    });
    expect(response.status).toBe(200);
    await expect(
      json<{ data: { workspace: { slug: string } } }>(response),
    ).resolves.toMatchObject({ data: { workspace: { slug: nextSlug } } });
    await expect(
      services.controlDatabase.pool.query<{ workspace_slug: string }>(
        `SELECT workspace_slug
           FROM public_skill_projections
          WHERE workspace_id = $1 AND skill_id = $2`,
        [organizationId, projectedSkillId],
      ),
    ).resolves.toMatchObject({ rows: [{ workspace_slug: nextSlug }] });
  });

  it("delivers an encrypted, hashed, role-scoped invitation", async () => {
    const response = await app.request(
      `/api/v1/workspaces/${organizationId}/invitations`,
      {
        method: "POST",
        headers: {
          ...headers(owner),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: `${recipientSuffix}@example.test`,
          role: "editor",
        }),
      },
    );
    expect(response.status).toBe(201);
    const serializedResponse = await response.text();
    expect(serializedResponse).not.toContain("spi_");

    const serializedMessage = JSON.stringify(messages.at(-1));
    const tokenMatch = serializedMessage.match(/invitations\/(spi_[A-Za-z0-9_-]+)/u);
    const deliveredToken = tokenMatch?.[1];
    expect(deliveredToken).toBeDefined();
    if (!deliveredToken) throw new Error("Invitation token was not delivered");
    invitationToken = deliveredToken;

    const persisted = await services.database.pool.query<{
      email_ciphertext: string;
      email_hash: string;
      token_hash: string;
    }>(
      `SELECT email_ciphertext, email_hash, token_hash
         FROM workspace_invitations
        WHERE workspace_id = $1`,
      [organizationId],
    );
    const row = persisted.rows[0];
    if (!row) throw new Error("Invitation was not persisted");
    expect(row.email_ciphertext).toMatch(/^v1\./u);
    expect(row.email_hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(row.token_hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(row)).not.toContain(`${recipientSuffix}@example.test`);
    expect(JSON.stringify(row)).not.toContain(invitationToken);
  });

  it("serializes concurrent invitations for the same normalized recipient", async () => {
    const before = messages.length;
    const request = () =>
      app.request(`/api/v1/workspaces/${organizationId}/invitations`, {
        method: "POST",
        headers: {
          ...headers(owner),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: ` ${outsiderSuffix.toUpperCase()}@EXAMPLE.TEST `,
          role: "viewer",
        }),
      });
    const results = await Promise.all([request(), request()]);
    expect(results.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(messages).toHaveLength(before + 1);
  });

  it("rejects identity mismatch, accepts once, and persists the requested role", async () => {
    const mismatch = await app.request(`/api/v1/invitations/${invitationToken}`, {
      headers: headers(outsider),
    });
    expect(mismatch.status).toBe(403);
    expect(await mismatch.text()).toContain("INVITATION_EMAIL_MISMATCH");

    const accepted = await app.request(
      `/api/v1/invitations/${invitationToken}/accept`,
      {
        method: "POST",
        headers: headers(recipient),
      },
    );
    expect(accepted.status).toBe(200);
    const membership = await services.database.pool.query<{ role: string }>(
      `SELECT role FROM workspace_memberships
        WHERE workspace_id = $1 AND user_id = $2`,
      [organizationId, recipient.userId],
    );
    expect(membership.rows[0]?.role).toBe("editor");

    const reused = await app.request(`/api/v1/invitations/${invitationToken}/accept`, {
      method: "POST",
      headers: headers(recipient),
    });
    expect(reused.status).toBe(409);
    expect(await reused.text()).toContain("INVITATION_USED");
  });

  it("enforces role hierarchy for membership changes", async () => {
    const editorPromotesSelf = await app.request(
      `/api/v1/workspaces/${organizationId}/members/${recipient.userId}`,
      {
        method: "PATCH",
        headers: {
          ...headers(recipient),
          "content-type": "application/json",
        },
        body: JSON.stringify({ role: "admin" }),
      },
    );
    expect(editorPromotesSelf.status).toBe(403);
    expect(await editorPromotesSelf.text()).toContain("WORKSPACE_FORBIDDEN");

    const ownerPromotes = await app.request(
      `/api/v1/workspaces/${organizationId}/members/${recipient.userId}`,
      {
        method: "PATCH",
        headers: {
          ...headers(owner),
          "content-type": "application/json",
        },
        body: JSON.stringify({ role: "admin" }),
      },
    );
    expect(ownerPromotes.status).toBe(200);
  });

  it("issues a one-time service secret and revokes it immediately", async () => {
    const created = await app.request(
      `/api/v1/workspaces/${organizationId}/service-principals`,
      {
        method: "POST",
        headers: {
          ...headers(owner),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: `review-agent-${suffix}`,
          role: "admin",
          scopes: ["skills:read", "skills:amend"],
        }),
      },
    );
    expect(created.status).toBe(201);
    const body = await json<{
      data: {
        credential: string;
        servicePrincipal: { id: string; credentialAvailable: boolean };
      };
    }>(created);
    serviceCredential = body.data.credential;
    servicePrincipalId = body.data.servicePrincipal.id;
    expect(body.data.servicePrincipal.credentialAvailable).toBe(true);
    expect(serviceCredential).toMatch(/^spk_[A-Za-z0-9_-]+$/u);

    const listing = await app.request(
      `/api/v1/workspaces/${organizationId}/service-principals`,
      { headers: headers(owner) },
    );
    const serializedListing = await listing.text();
    expect(serializedListing).not.toContain(serviceCredential);
    expect(serializedListing).not.toContain("credentialHash");
    expect(serializedListing).not.toMatch(/authfn|credentialProvider/iu);

    const persisted = await services.database.pool.query<{
      authfn_api_key_id: string;
      secret_hash: string;
      metadata: Record<string, unknown>;
      user_id: string | null;
    }>(
      `SELECT sp.authfn_api_key_id, key.secret_hash,
              key.metadata, key.user_id
         FROM service_principals sp
         JOIN authfn_api_keys key ON key.id = sp.authfn_api_key_id
        WHERE sp.id = $1`,
      [servicePrincipalId],
    );
    const persistedCredential = persisted.rows[0];
    if (!persistedCredential) throw new Error("AuthFn credential was not persisted");
    serviceAuthFnKeyId = persistedCredential.authfn_api_key_id;
    expect(persistedCredential.secret_hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(persistedCredential.user_id).toBeNull();
    expect(JSON.stringify(persistedCredential)).not.toContain(serviceCredential);
    expect(persistedCredential.metadata).toMatchObject({
      kind: "skillplane_service_principal",
      servicePrincipalId,
      workspaceId: organizationId,
      credentialVersion: 1,
    });

    const access = await app.request("/api/v1/skills/search?q=review", {
      headers: {
        authorization: `Bearer ${serviceCredential}`,
        "x-skillplane-workspace-id": organizationId,
      },
    });
    expect(access.status).toBe(200);

    const overScoped = await app.request("/api/v1/audit", {
      headers: {
        authorization: `Bearer ${serviceCredential}`,
        "x-skillplane-workspace-id": organizationId,
      },
    });
    expect(overScoped.status).toBe(403);
    expect(await overScoped.text()).toContain("AUTH_SCOPE_REQUIRED");

    const rotated = await app.request(
      `/api/v1/workspaces/${organizationId}/service-principals/${servicePrincipalId}/rotate`,
      {
        method: "POST",
        headers: {
          ...headers(owner),
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    expect(rotated.status).toBe(200);
    const rotation = await json<{ data: { credential: string } }>(rotated);
    const replacementCredential = rotation.data.credential;
    expect(replacementCredential).toMatch(/^spk_/u);
    expect(replacementCredential).not.toBe(serviceCredential);

    const oldDenied = await app.request("/api/v1/skills/search?q=review", {
      headers: {
        authorization: `Bearer ${serviceCredential}`,
        "x-skillplane-workspace-id": organizationId,
      },
    });
    expect(oldDenied.status).toBe(401);
    const oldAuthFnKey = await services.database.pool.query<{
      revoked_at: Date | null;
    }>("SELECT revoked_at FROM authfn_api_keys WHERE id = $1", [serviceAuthFnKeyId]);
    expect(oldAuthFnKey.rows[0]?.revoked_at).toBeInstanceOf(Date);

    serviceCredential = replacementCredential;
    const replacementAccess = await app.request("/api/v1/skills/search?q=review", {
      headers: {
        authorization: `Bearer ${serviceCredential}`,
        "x-skillplane-workspace-id": organizationId,
      },
    });
    expect(replacementAccess.status).toBe(200);

    const revokeSpy = vi
      .spyOn(services.auth.apiKeys, "revoke")
      .mockRejectedValueOnce(new Error("simulated AuthFn cleanup outage"));
    const reconciledRotation = await app.request(
      `/api/v1/workspaces/${organizationId}/service-principals/${servicePrincipalId}/rotate`,
      {
        method: "POST",
        headers: {
          ...headers(owner),
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    expect(reconciledRotation.status).toBe(200);
    const reconciled = await json<{ data: { credential: string } }>(reconciledRotation);
    serviceCredential = reconciled.data.credential;
    revokeSpy.mockRestore();

    const cleanupAudit = await services.controlDatabase.pool.query<{
      error_code: string | null;
      metadata: Record<string, unknown>;
    }>(
      `SELECT metadata->>'errorCode' AS error_code, metadata
         FROM control_plane_audit_events
        WHERE resource_id = $1
          AND event_type = 'service_principal.authfn_key_cleanup_failed'
        ORDER BY occurred_at DESC, id DESC
        LIMIT 1`,
      [servicePrincipalId],
    );
    expect(cleanupAudit.rows[0]).toMatchObject({
      error_code: "AUTHFN_KEY_CLEANUP_FAILED",
      metadata: expect.objectContaining({ cleanupReason: "rotation" }),
    });

    const deleteRevokeSpy = vi
      .spyOn(services.auth.apiKeys, "revoke")
      .mockRejectedValueOnce(new Error("simulated AuthFn revocation outage"));
    const revoked = await app.request(
      `/api/v1/workspaces/${organizationId}/service-principals/${servicePrincipalId}`,
      {
        method: "DELETE",
        headers: headers(owner),
      },
    );
    expect(revoked.status).toBe(200);
    deleteRevokeSpy.mockRestore();

    const locallyRevoked = await services.database.pool.query<{
      revoked_at: Date | null;
    }>("SELECT revoked_at FROM service_principals WHERE id = $1", [servicePrincipalId]);
    expect(locallyRevoked.rows[0]?.revoked_at).toBeInstanceOf(Date);
    const revocationCleanupAudit = await services.controlDatabase.pool.query<{
      metadata: Record<string, unknown>;
    }>(
      `SELECT metadata
         FROM control_plane_audit_events
        WHERE resource_id = $1
          AND event_type = 'service_principal.authfn_key_cleanup_failed'
          AND metadata->>'cleanupReason' = 'revocation'
        ORDER BY occurred_at DESC, id DESC
        LIMIT 1`,
      [servicePrincipalId],
    );
    expect(revocationCleanupAudit.rows[0]?.metadata).toMatchObject({
      cleanupReason: "revocation",
    });

    const currentKey = await services.database.pool.query<{
      authfn_api_key_id: string | null;
    }>("SELECT authfn_api_key_id FROM service_principals WHERE id = $1", [
      servicePrincipalId,
    ]);
    const currentKeyId = currentKey.rows[0]?.authfn_api_key_id;
    if (!currentKeyId) throw new Error("Service principal key was not retained");
    await services.auth.apiKeys.revoke({
      keyId: currentKeyId,
      actorId: owner.userId,
      requestId: "req_cleanup_revocation",
    });

    const denied = await app.request("/api/v1/skills/search?q=review", {
      headers: {
        authorization: `Bearer ${serviceCredential}`,
        "x-skillplane-workspace-id": organizationId,
      },
    });
    expect(denied.status).toBe(401);
    expect(await denied.text()).toContain("AUTH_INVALID");
    const activeKey = await services.database.pool.query<{
      id: string;
      revoked_at: Date | null;
    }>(
      `SELECT key.id, key.revoked_at
         FROM authfn_api_keys key
         JOIN service_principals sp ON sp.authfn_api_key_id = key.id
        WHERE sp.id = $1`,
      [servicePrincipalId],
    );
    expect(activeKey.rows[0]?.revoked_at).toBeInstanceOf(Date);

    const lifecycleAudit = await services.controlDatabase.pool.query<{
      event_type: string;
      metadata: Record<string, unknown>;
    }>(
      `SELECT event_type, metadata
         FROM control_plane_audit_events
        WHERE resource_id = $1
          AND event_type IN (
            'service_principal.created',
            'service_principal.credential_rotated',
            'service_principal.revoked'
          )
        ORDER BY occurred_at, id`,
      [servicePrincipalId],
    );
    expect(lifecycleAudit.rows.map((event) => event.event_type)).toEqual([
      "service_principal.created",
      "service_principal.credential_rotated",
      "service_principal.credential_rotated",
      "service_principal.revoked",
    ]);
    expect(JSON.stringify(lifecycleAudit.rows)).not.toContain(serviceCredential);
  });

  it("uses AuthFn expiration as the authentication authority", async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
    const created = await app.request(
      `/api/v1/workspaces/${organizationId}/service-principals`,
      {
        method: "POST",
        headers: {
          ...headers(owner),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: `expiring-agent-${suffix}`,
          role: "viewer",
          scopes: ["skills:read"],
          expiresAt,
        }),
      },
    );
    expect(created.status).toBe(201);
    const body = await json<{
      data: { credential: string; servicePrincipal: { id: string } };
    }>(created);
    await services.database.pool.query(
      `UPDATE authfn_api_keys
          SET expires_at = now() - interval '1 second'
        WHERE id = (
          SELECT authfn_api_key_id FROM service_principals WHERE id = $1
        )`,
      [body.data.servicePrincipal.id],
    );
    const denied = await app.request("/api/v1/skills/search?q=expired", {
      headers: {
        authorization: `Bearer ${body.data.credential}`,
        "x-skillplane-workspace-id": organizationId,
      },
    });
    expect(denied.status).toBe(401);
  });

  it("rejects removed credentials and reissues a credential for existing principals", async () => {
    const removedCredential = `sps_${crypto.randomUUID().replaceAll("-", "")}${crypto
      .randomUUID()
      .replaceAll("-", "")}`;
    const existingPrincipalId = `service-principal:existing-${suffix}`;
    await services.database.pool.query(
      `INSERT INTO service_principals
         (id, workspace_id, name, role, scopes, created_by_user_id)
       VALUES ($1, $2, $3, 'viewer', $4, $5)`,
      [
        existingPrincipalId,
        organizationId,
        `existing-agent-${suffix}`,
        ["skills:read"],
        owner.userId,
      ],
    );

    const removedAccess = await app.request("/api/v1/skills/search?q=removed", {
      headers: {
        authorization: `Bearer ${removedCredential}`,
        "x-skillplane-workspace-id": organizationId,
      },
    });
    expect(removedAccess.status).toBe(401);

    const listing = await app.request(
      `/api/v1/workspaces/${organizationId}/service-principals`,
      { headers: headers(owner) },
    );
    const listed = await json<{
      data: { servicePrincipals: { id: string; credentialAvailable: boolean }[] };
    }>(listing);
    expect(
      listed.data.servicePrincipals.find(({ id }) => id === existingPrincipalId),
    ).toMatchObject({ credentialAvailable: false });

    const rotated = await app.request(
      `/api/v1/workspaces/${organizationId}/service-principals/${existingPrincipalId}/rotate`,
      {
        method: "POST",
        headers: {
          ...headers(owner),
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    expect(rotated.status).toBe(200);
    const rotation = await json<{ data: { credential: string } }>(rotated);
    expect(rotation.data.credential).toMatch(/^spk_/u);

    const access = await app.request("/api/v1/skills/search?q=existing", {
      headers: {
        authorization: `Bearer ${rotation.data.credential}`,
        "x-skillplane-workspace-id": organizationId,
      },
    });
    expect(access.status).toBe(200);
    const reissued = await services.database.pool.query<{
      authfn_api_key_id: string | null;
    }>(
      `SELECT authfn_api_key_id
         FROM service_principals
        WHERE id = $1`,
      [existingPrincipalId],
    );
    expect(reissued.rows[0]?.authfn_api_key_id).toMatch(/^key_/u);

    const removedColumn = await services.database.pool.query(
      `SELECT 1
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'service_principals'
          AND column_name = 'credential_hash'`,
    );
    expect(removedColumn.rowCount).toBe(0);
  });

  it("serializes concurrent owner removals so one owner always remains", async () => {
    const promoted = await app.request(
      `/api/v1/workspaces/${organizationId}/members/${recipient.userId}`,
      {
        method: "PATCH",
        headers: {
          ...headers(owner),
          "content-type": "application/json",
        },
        body: JSON.stringify({ role: "owner" }),
      },
    );
    expect(promoted.status).toBe(200);

    const [ownerRemoval, recipientRemoval] = await Promise.all([
      app.request(`/api/v1/workspaces/${organizationId}/members/${owner.userId}`, {
        method: "DELETE",
        headers: headers(owner),
      }),
      app.request(`/api/v1/workspaces/${organizationId}/members/${recipient.userId}`, {
        method: "DELETE",
        headers: headers(recipient),
      }),
    ]);
    expect([ownerRemoval.status, recipientRemoval.status].sort()).toEqual([200, 403]);
    const remaining = await services.database.pool.query<{
      owners: string;
    }>(
      `SELECT count(*)::text AS owners
         FROM workspace_memberships
        WHERE workspace_id = $1 AND role = 'owner'`,
      [organizationId],
    );
    expect(remaining.rows[0]?.owners).toBe("1");
  });
});

describe("entry attribution", () => {
  const labels = ["both", "concurrent", "missing", "invalid", "entry-only"] as const;
  type Label = (typeof labels)[number];
  const fixtures = new Map<Label, TenantFixture>();

  function fixture(label: Label): TenantFixture {
    const value = fixtures.get(label);
    if (!value) throw new Error(`Missing test fixture ${label}`);
    return value;
  }

  function listWorkspaces(label: Label, attribution: Record<string, string> = {}) {
    return app.request("/api/v1/workspaces", {
      headers: { ...headers(fixture(label)), ...attribution },
    });
  }

  async function stored(label: Label) {
    const { rows } = await services.database.pool.query<{
      signup_from: string | null;
      entry_from: string | null;
    }>(
      "SELECT signup_from, entry_from FROM workspaces WHERE personal_owner_user_id = $1",
      [fixture(label).userId],
    );
    return rows;
  }

  function events() {
    return posthog.capture.mock.calls.map(
      ([event]) =>
        event as unknown as {
          readonly event: string;
          readonly properties: Record<string, unknown>;
        },
    );
  }

  function eventAttribution() {
    return events().map(({ event, properties }) => ({
      event,
      signup_from: properties.signup_from,
      entry_from: properties.entry_from,
    }));
  }

  beforeAll(async () => {
    for (const label of labels) {
      fixtures.set(
        label,
        await seedTenantFixture(databaseUrl, `entry-${label}-${suffix}`),
      );
    }
  });

  beforeEach(() => posthog.capture.mockClear());

  afterAll(async () => {
    await services.database.pool.query(
      "DELETE FROM workspaces WHERE personal_owner_user_id = ANY($1::text[])",
      [[...fixtures.values()].map(({ userId }) => userId)],
    );
    for (const label of fixtures.keys()) {
      await purgeTenantFixture(databaseUrl, `entry-${label}-${suffix}`);
    }
  });

  it("records both values once and keeps them out of the workspace response", async () => {
    const first = await listWorkspaces("both", {
      [SIGNUP_FROM_HEADER]: "hero-b",
      [ENTRY_FROM_HEADER]: "chatgpt-ad-b",
    });
    expect(first.status).toBe(200);
    const body = await first.text();
    expect(body).not.toContain("entry_from");
    expect(body).not.toContain("chatgpt-ad-b");

    const attribution = { signup_from: "hero-b", entry_from: "chatgpt-ad-b" };
    expect(await stored("both")).toEqual([attribution]);
    expect(eventAttribution()).toEqual([
      { event: "account_created", ...attribution },
      { event: "workspace_created", ...attribution },
    ]);

    await listWorkspaces("both", {
      [SIGNUP_FROM_HEADER]: "nav-none",
      [ENTRY_FROM_HEADER]: "later-ad",
    });
    expect(await stored("both")).toEqual([attribution]);
    expect(posthog.capture).toHaveBeenCalledTimes(2);

    posthog.capture.mockClear();
    const organization = await app.request("/api/v1/workspaces", {
      method: "POST",
      headers: {
        ...headers(fixture("both")),
        "content-type": "application/json",
        [ENTRY_FROM_HEADER]: "chatgpt-ad-b",
      },
      body: JSON.stringify({
        name: `Entry ${suffix}`,
        slug: `entry-${suffix}`,
        regionId: "legacy",
      }),
    });
    expect(organization.status).toBe(201);
    const created = (await organization.json()) as {
      data: { workspace: { id: string } };
    };
    const { rows } = await services.database.pool.query(
      "SELECT entry_from FROM workspaces WHERE id = $1",
      [created.data.workspace.id],
    );
    await services.database.pool.query("DELETE FROM workspaces WHERE id = $1", [
      created.data.workspace.id,
    ]);
    expect(rows).toEqual([{ entry_from: null }]);
    expect(eventAttribution()).toEqual([
      { event: "workspace_created", signup_from: undefined, entry_from: undefined },
    ]);
  });

  it("keeps one winning pair under concurrent first requests", async () => {
    const pairs = [
      { signup_from: "hero-b", entry_from: "chatgpt-ad-b" },
      { signup_from: "nav-none", entry_from: "search-ad-a" },
    ] as const;
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) => {
        const pair = index % 2 === 0 ? pairs[0] : pairs[1];
        return listWorkspaces("concurrent", {
          [SIGNUP_FROM_HEADER]: pair.signup_from,
          [ENTRY_FROM_HEADER]: pair.entry_from,
        });
      }),
    );
    expect(responses.every(({ status }) => status === 200)).toBe(true);
    const rows = await stored("concurrent");
    expect(rows).toHaveLength(1);
    expect(pairs).toContainEqual(rows[0]);
    expect(eventAttribution()).toEqual([
      { event: "account_created", ...rows[0] },
      { event: "workspace_created", ...rows[0] },
    ]);
  });

  it.each([
    ["missing", undefined],
    ["invalid", "invalid-entry@example.test"],
  ] as const)("keeps a valid from when entry_from is %s", async (label, entryFrom) => {
    const logs = (["log", "info", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method),
    );
    try {
      const response = await listWorkspaces(label, {
        [SIGNUP_FROM_HEADER]: "hero-b",
        ...(entryFrom ? { [ENTRY_FROM_HEADER]: entryFrom } : {}),
      });
      expect(response.status).toBe(200);
      expect(await stored(label)).toEqual([
        { signup_from: "hero-b", entry_from: null },
      ]);
      expect(posthog.capture).toHaveBeenCalledTimes(2);
      for (const { properties } of events()) {
        expect(properties).toHaveProperty("signup_from", "hero-b");
        expect(properties).not.toHaveProperty("entry_from");
      }
      const emitted = JSON.stringify([events(), logs.map((log) => log.mock.calls)]);
      if (entryFrom) expect(emitted).not.toContain(entryFrom);
      expect(emitted).not.toContain(`entry-${label}-${suffix}@example.test`);
    } finally {
      logs.forEach((log) => log.mockRestore());
    }
  });

  it("records a valid entry_from when from is invalid", async () => {
    await listWorkspaces("entry-only", {
      [SIGNUP_FROM_HEADER]: "Hero-B",
      [ENTRY_FROM_HEADER]: "chatgpt-ad-b",
    });
    expect(await stored("entry-only")).toEqual([
      { signup_from: null, entry_from: "chatgpt-ad-b" },
    ]);
    for (const { properties } of events()) {
      expect(properties).toHaveProperty("entry_from", "chatgpt-ad-b");
      expect(properties).not.toHaveProperty("signup_from");
    }
  });
});
