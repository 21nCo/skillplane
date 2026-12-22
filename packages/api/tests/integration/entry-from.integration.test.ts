import { ENTRY_FROM_HEADER, SIGNUP_FROM_HEADER } from "@skillplane/auth/session";
import { migrateDatabase, resolveTestDatabaseUrl } from "@skillplane/db";
import {
  purgeTenantFixture,
  seedTenantFixture,
  TestObjectStorage,
  type TenantFixture,
} from "@skillplane/testing";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { buildApiServices, createApiApp, type ApiServices } from "../../src/index.js";

interface CapturedEvent {
  readonly distinctId: string;
  readonly event: string;
  readonly properties: Record<string, unknown>;
}

const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const labels = ["both", "concurrent", "missing", "invalid", "entry-only"] as const;
type Label = (typeof labels)[number];
const fixtures = new Map<Label, TenantFixture>();
const capture = vi.fn<(event: CapturedEvent) => void>();
let databaseUrl: string;
let services: ApiServices;
let app: ReturnType<typeof createApiApp>;

function fixture(label: Label): TenantFixture {
  const value = fixtures.get(label);
  if (!value) throw new Error(`Missing test fixture ${label}`);
  return value;
}

function listWorkspaces(label: Label, attribution: Record<string, string> = {}) {
  return app.request("/api/v1/workspaces", {
    headers: {
      authorization: `Bearer ${fixture(label).sessionToken}`,
      ...attribution,
    },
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

function eventAttribution() {
  return capture.mock.calls.map(([{ event, properties }]) => ({
    event,
    signup_from: properties.signup_from,
    entry_from: properties.entry_from,
  }));
}

beforeAll(async () => {
  databaseUrl = await resolveTestDatabaseUrl();
  await migrateDatabase(databaseUrl);
  for (const label of labels) {
    fixtures.set(
      label,
      await seedTenantFixture(databaseUrl, `entry-${label}-${suffix}`),
    );
  }
  services = await buildApiServices({
    RUNTIME_ENV: "local",
    DATABASE_ADAPTER: "postgres",
    AUTH_MODE: "otp",
    DATABASE_URL: databaseUrl,
    SKILL_BUNDLES: new TestObjectStorage(),
    EMAIL_PROVIDER: "cloudflare-email",
    AUTHFN_SECRET: "entry-from-integration-authfn-secret-32-chars",
    TURNSTILE_SECRET_KEY: "entry-from-integration-turnstile-secret",
    TURNSTILE_ALLOWED_HOSTNAMES: "localhost",
    PUBLIC_TURNSTILE_SITE_KEY: "entry-from-integration-site-key",
    SKILLPLANE_OTP_FROM: "Skillplane Local <no-reply@auth-dev.skillplane.dev>",
    SEND_EMAIL: { send: () => Promise.resolve({ messageId: "test-message" }) },
  });
  app = createApiApp({
    requestId: () => "req_attribution",
    getServices: async () => services,
    createPostHog: () => ({ capture, shutdown: async () => undefined }),
  });
});

beforeEach(() => capture.mockClear());

afterAll(async () => {
  await services.database.pool.query(
    "DELETE FROM workspaces WHERE personal_owner_user_id = ANY($1::text[])",
    [[...fixtures.values()].map(({ userId }) => userId)],
  );
  await services.datafn.close();
  await services.email?.close();
  await services.database.close();
  for (const label of labels) {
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
  expect(capture).toHaveBeenCalledTimes(2);

  capture.mockClear();
  const organization = await app.request("/api/v1/workspaces", {
    method: "POST",
    headers: {
      authorization: `Bearer ${fixture("both").sessionToken}`,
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
    expect(await stored(label)).toEqual([{ signup_from: "hero-b", entry_from: null }]);
    expect(capture).toHaveBeenCalledTimes(2);
    for (const [{ properties }] of capture.mock.calls) {
      expect(properties).toHaveProperty("signup_from", "hero-b");
      expect(properties).not.toHaveProperty("entry_from");
    }
    const emitted = JSON.stringify([
      capture.mock.calls,
      logs.map((log) => log.mock.calls),
    ]);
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
  for (const [{ properties }] of capture.mock.calls) {
    expect(properties).toHaveProperty("entry_from", "chatgpt-ad-b");
    expect(properties).not.toHaveProperty("signup_from");
  }
});
