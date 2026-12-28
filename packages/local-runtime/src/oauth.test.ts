import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type * as Timers from "node:timers/promises";
import { expect, test, vi, onTestFinished } from "vitest";
import { LocalStore } from "./store.js";
import { CredentialMissing, OsSecretStore, Profiles } from "./profiles.js";
import { accessToken, login, logout } from "./oauth.js";
import { CloudWorkspaceProvider } from "./cloud-provider.js";
import { RuntimeError, type WorkspaceProvider } from "./contracts.js";
import { Runtime } from "./runtime.js";

// Lets one test skip the pauses between two looks at the lease.
const sleeps = vi.hoisted(() => ({ instant: false }));
vi.mock("node:timers/promises", async (original) => {
  const real = await original<typeof Timers>();
  return {
    ...real,
    setTimeout: (ms: number) =>
      sleeps.instant ? Promise.resolve() : real.setTimeout(ms),
  };
});

const endpoint = "https://mcp.skillplane.dev/mcp";
const browserFetch = globalThis.fetch;
const resilient = { mode: "resilient", version: { kind: "latest" } } as const;

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "skillplane-oauth-"));
  const store = new LocalStore(root);
  const secrets = new Map<string, string>();
  const profiles = new Profiles(store, {
    async get(k) {
      return secrets.get(k) ?? "";
    },
    async set(k, v) {
      secrets.set(k, v);
    },
    async delete(k) {
      secrets.delete(k);
    },
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  let challenge = "";
  let rotations = 0;
  let revoked = false;
  const grants = { scope: "skills:read", allowLogout: true, deny: false };
  const api = vi.fn(async (url: URL | string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    const target = new URL(url);
    expect(target.origin).toBe("https://app.skillplane.dev");
    if (target.pathname === "/auth/oauth/register") {
      const meta = JSON.parse(String(init.body)) as Record<string, unknown>;
      expect(meta.token_endpoint_auth_method).toBe("none");
      return Response.json({ ...meta, client_id: "test-client" });
    }
    const params = new URLSearchParams(String(init.body));
    expect(params.get("client_id")).toBe("test-client");
    if (target.pathname === "/auth/oauth/revoke") {
      expect(params.get("token")).toBe("test-refresh-" + rotations);
      revoked = grants.allowLogout;
      return new Response(null, { status: revoked ? 200 : 503 });
    }
    expect(target.pathname).toBe("/auth/oauth/token");
    expect(params.get("resource")).toBe(endpoint);
    if (params.get("grant_type") === "authorization_code") {
      expect(params.get("code")).toBe("test-code");
      expect(
        createHash("sha256")
          .update(params.get("code_verifier") ?? "")
          .digest("base64url"),
      ).toBe(challenge);
    } else {
      expect(params.get("grant_type")).toBe("refresh_token");
      expect(params.get("refresh_token")).toBe("test-refresh-" + rotations++);
    }
    return Response.json({
      token_type: "Bearer",
      expires_in: 3600,
      access_token: "test-access-" + rotations,
      refresh_token: "test-refresh-" + rotations,
      scope: grants.scope,
    });
  });
  vi.stubGlobal("fetch", api);
  const browser = async (url: URL) => {
    expect(url.origin).toBe("https://app.skillplane.dev");
    const q = url.searchParams;
    expect(q.get("scope")).toBe("skills:read");
    expect(q.get("resource")).toBe(endpoint);
    expect(q.get("code_challenge_method")).toBe("S256");
    challenge = q.get("code_challenge") ?? "";
    const callback = new URL(q.get("redirect_uri") ?? "");
    expect(callback.hostname).toBe("127.0.0.1");
    callback.searchParams.set("state", "test-wrong-state");
    expect((await browserFetch(callback)).status).toBe(400);
    callback.searchParams.set("state", q.get("state") ?? "");
    if (grants.deny) callback.searchParams.set("error", "access_denied");
    else callback.searchParams.set("code", "test-code");
    expect((await browserFetch(callback)).status).toBe(200);
  };
  return { browser, grants, profiles, secrets, revoked: () => revoked };
}

test("browser callback, PKCE, rotation and logout keep OAuth credentials out of SQLite", async () => {
  const { profiles, browser, secrets, revoked, grants } = fixture();
  const result = await login(profiles, "work", browser);
  const profile = profiles.get("work", endpoint);
  expect(await accessToken(profiles, profile)).toBe("test-access-0");
  expect(JSON.stringify([result, profiles.store.entries("")])).not.toContain(
    "test-access",
  );
  expect(JSON.stringify(profiles.store.entries(""))).not.toContain("test-refresh");
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 3600000);
  expect(await accessToken(profiles, profile)).toBe("test-access-1");
  expect(await accessToken(profiles, profile)).toBe("test-access-1");
  grants.allowLogout = false;
  await expect(logout(profiles, "work")).rejects.toMatchObject({
    code: "LOGOUT_FAILED",
  });
  expect(secrets.size).toBe(1);
  grants.allowLogout = true;
  await logout(profiles, "work");
  expect(revoked()).toBe(true);
  expect(secrets.size).toBe(0);
  expect(profiles.list()).toEqual([]);
});

test("denied consent and overbroad grants never install a profile", async () => {
  const { profiles, grants, secrets, browser } = fixture();
  grants.deny = true;
  await expect(login(profiles, "work", browser)).rejects.toMatchObject({
    code: "LOGIN_DENIED",
  });
  grants.deny = false;
  grants.scope = "skills:write skills:read";
  await expect(login(profiles, "work", browser)).rejects.toMatchObject({
    code: "LOGIN_FAILED",
  });
  expect(secrets.size).toBe(0);
  expect(profiles.list()).toEqual([]);
});

test("API keys stay separate and only OAuth omits the client caller", async () => {
  const { profiles, browser } = fixture();
  await profiles.add("ci", endpoint, "test-account", "test-api-token");
  await expect(logout(profiles, "ci")).rejects.toMatchObject({
    code: "PROFILE_IDENTITY_CONFLICT",
  });
  await expect(login(profiles, "ci", browser)).rejects.toMatchObject({
    code: "PROFILE_EXISTS",
  });
  await login(profiles, "work", browser);
  await expect(
    profiles.add("work", endpoint, "test-client", "test-api-token"),
  ).rejects.toMatchObject({ code: "PROFILE_IDENTITY_CONFLICT" });
  for (const profile of ["ci", "work"]) {
    const cloud = CloudWorkspaceProvider.fromProfiles(
      { provider: "cloud", profile, endpoint, id: "workspace:test" },
      profiles,
    );
    const call = vi
      .spyOn(cloud.transport, "call")
      .mockRejectedValue(new Error("test-stop"));
    await expect(cloud.list()).rejects.toThrow("test-stop");
    expect("caller" in (call.mock.calls[0]?.[1] ?? {})).toBe(profile === "ci");
  }
});

test("signing in again replaces a session whose credential is gone", async () => {
  const { profiles, browser, secrets } = fixture();
  await login(profiles, "work", browser);
  const old = profiles.get("work", endpoint);
  secrets.clear();
  await login(profiles, "work", browser);
  const current = profiles.get("work", endpoint);
  expect(current.credentialRef).not.toBe(old.credentialRef);
  expect(secrets.size).toBe(1);
  expect(await accessToken(profiles, current)).toBe("test-access-0");
  await login(profiles, "work", browser);
  expect(secrets.size).toBe(1);
  expect(profiles.list()).toHaveLength(1);
});

/** Signs in twice under one name; the answer applies to ending the first one. */
async function signInAgain(
  answer: () => Promise<Response>,
  exchange?: () => Promise<Response>,
  deny = false,
) {
  const { profiles, browser, secrets, grants } = fixture();
  await login(profiles, "work", browser);
  const old = profiles.get("work", endpoint);
  const name = "oauth-" + old.credentialRef;
  const stored = JSON.parse(
    Buffer.from(secrets.get(name) ?? "", "base64url").toString(),
  ) as { tokens: Record<string, unknown> };
  stored.tokens.refresh_token = "test-refresh-old";
  secrets.set(name, Buffer.from(JSON.stringify(stored)).toString("base64url"));
  const before = [...secrets];
  const server = globalThis.fetch;
  const calls: (string | null)[] = [];
  grants.deny = deny;
  vi.stubGlobal("fetch", (url: URL | string, init: RequestInit) => {
    if (String(url).endsWith("/token")) {
      calls.push("exchange");
      return exchange ? exchange() : server(url, init);
    }
    if (!String(url).endsWith("/revoke")) return server(url, init);
    calls.push(new URLSearchParams(String(init.body)).get("token"));
    // Until the server has answered, the old sign-in is still the stored one.
    expect(profiles.get("work", endpoint)).toEqual(old);
    expect(secrets.has(name)).toBe(true);
    return answer();
  });
  const result = login(profiles, "work", browser);
  await result.catch(() => undefined);
  vi.stubGlobal("fetch", server);
  return { result, profiles, secrets, old, before, calls, browser };
}

test.each([
  ["ended", () => new Response(null, { status: 200 })],
  ["unknown", () => Response.json({ error: "invalid_client" }, { status: 401 })],
])("signing in again replaces a session the server calls %s", async (_, answer) => {
  const { result, profiles, secrets, old, calls } = await signInAgain(async () =>
    answer(),
  );
  await expect(result).resolves.toMatchObject({ alias: "work" });
  const current = profiles.get("work", endpoint);
  expect(current.credentialRef).not.toBe(old.credentialRef);
  expect([...secrets.keys()]).toEqual(["oauth-" + current.credentialRef]);
  expect(calls).toEqual(["test-refresh-old", "exchange"]);
});

test.each([
  ["no network", "REQUEST_FAILED", () => Promise.reject(new TypeError("fetch failed"))],
  ["a server error", "LOGOUT_FAILED", async () => new Response(null, { status: 503 })],
  [
    "a rate limit",
    "LOGOUT_FAILED",
    async () => Response.json({ error: "rate_limited" }, { status: 429 }),
  ],
])(
  "signing in again keeps the old session when it cannot be ended: %s",
  async (_, code, answer: () => Promise<Response>) => {
    const { result, profiles, secrets, old, before, calls } = await signInAgain(answer);
    await expect(result).rejects.toMatchObject({
      code,
      message: expect.stringContaining("Try again later."),
    });
    expect(profiles.get("work", endpoint)).toEqual(old);
    expect([...secrets]).toEqual(before);
    // Without an exchange the server made no second session.
    expect(calls).toEqual(["test-refresh-old"]);
  },
);

test.each([
  [
    "no network",
    "Could not reach the sign-in server.",
    () => Promise.reject(new TypeError("fetch failed")),
  ],
  [
    "a refusal",
    "The sign-in was not completed.",
    async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
  ],
])(
  "an exchange that fails after the old session ended leaves the way free: %s",
  async (_, message, exchange: () => Promise<Response>) => {
    const { result, profiles, secrets, old, before, calls, browser } =
      await signInAgain(async () => new Response(null, { status: 200 }), exchange);
    await expect(result).rejects.toMatchObject({
      code: "LOGIN_FAILED",
      message: expect.stringContaining(message),
    });
    expect(calls).toEqual(["test-refresh-old", "exchange"]);
    expect([...secrets]).toEqual(before);
    const server = globalThis.fetch;
    vi.stubGlobal("fetch", (url: URL | string, init: RequestInit) =>
      new URLSearchParams(String(init.body)).get("token") === "test-refresh-old"
        ? Promise.resolve(new Response(null, { status: 200 }))
        : server(url, init),
    );
    await login(profiles, "work", browser);
    expect(profiles.get("work", endpoint).credentialRef).not.toBe(old.credentialRef);
    expect(secrets.size).toBe(1);
  },
);

test("cancelling in the browser does not end the old session", async () => {
  const { result, profiles, secrets, old, before, calls } = await signInAgain(
    () => Promise.reject(new Error("must not be called")),
    undefined,
    true,
  );
  await expect(result).rejects.toMatchObject({ code: "LOGIN_DENIED" });
  expect(profiles.get("work", endpoint)).toEqual(old);
  expect([...secrets]).toEqual(before);
  expect(calls).toEqual([]);
});

test("signing in again keeps a key that the credential store refuses to show", async () => {
  const { profiles, browser, secrets } = fixture();
  await login(profiles, "work", browser);
  const old = profiles.get("work", endpoint);
  const name = "oauth-" + old.credentialRef;
  const before = [...secrets];
  const get = profiles.secrets.get.bind(profiles.secrets);
  let refusal = new RuntimeError("CREDENTIAL_UNAVAILABLE");
  vi.spyOn(profiles.secrets, "get").mockImplementation((k) =>
    k === name ? Promise.reject(refusal) : get(k),
  );
  const server = vi.mocked(globalThis.fetch);
  server.mockClear();
  const refused = {
    code: "CREDENTIAL_UNAVAILABLE",
    message:
      "The keychain did not give access to the saved sign-in, so it was left as it is. Allow access and try again.",
  };
  await expect(login(profiles, "work", browser)).rejects.toMatchObject(refused);
  expect(server.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/auth/oauth/register",
  ]);
  await expect(logout(profiles, "work")).rejects.toMatchObject(refused);
  expect(profiles.get("work", endpoint)).toEqual(old);
  expect([...secrets]).toEqual(before);
  refusal = new CredentialMissing();
  await login(profiles, "work", browser);
  expect(profiles.get("work", endpoint).credentialRef).not.toBe(old.credentialRef);
});

/** A stand-in for the credential program of a platform; it notes each question. */
function secretProgram(platform: string, lookup: string, search: string) {
  const bin = mkdtempSync(join(realpathSync(tmpdir()), "skillplane-secret-"));
  const log = join(bin, "asked");
  const script = `#!/bin/sh
echo "$*" >> "${log}"
if [ "$1" = search ]; then ${search || "exit 9"}; else ${lookup}; fi
`;
  const program = platform === "darwin" ? "security" : "secret-tool";
  writeFileSync(join(bin, program), script, { mode: 0o755 });
  const actual = process.platform;
  onTestFinished(() => {
    Object.defineProperty(process, "platform", { value: actual });
    vi.unstubAllEnvs();
    rmSync(bin, { recursive: true, force: true });
  });
  vi.stubEnv("PATH", bin);
  Object.defineProperty(process, "platform", { value: platform });
  return { asked: () => readFileSync(log, "utf8").trimEnd().split("\n") };
}

// The answers of secret-tool were read on Debian 13 (0.21.7) and Ubuntu 22.04 (0.20.5).
const noService = "echo 'no such service' >&2; exit 1";
test.each([
  ["security: no such key", "darwin", "echo 'not found' >&2; exit 44", "", true],
  ["security: refused", "darwin", "echo 'not allowed' >&2; exit 128", "", false],
  ["secret-tool: no such key", "linux", "exit 1", "exit 0", true],
  [
    "secret-tool: keyring locked",
    "linux",
    "exit 1",
    "echo 'label = Skillplane'; echo 'Cannot get secret of a locked object' >&2; exit 0",
    false,
  ],
  [
    "secret-tool: unlocked between the two questions",
    "linux",
    "exit 1",
    "echo 'secret = test-secret-value'; echo 'attribute' >&2; exit 0",
    false,
  ],
  [
    "secret-tool: only a complaint",
    "linux",
    "exit 1",
    "echo 'test' >&2; exit 0",
    false,
  ],
  ["secret-tool: search fails silently", "linux", "exit 1", "exit 1", false],
  ["secret-tool: no secret service", "linux", noService, noService, false],
])("%s", async (_, platform, lookup, search, missing) => {
  const { asked } = secretProgram(platform, lookup, search);
  const error: unknown = await new OsSecretStore().get("test-key").catch((e) => e);
  expect(error).toMatchObject({
    code: "CREDENTIAL_UNAVAILABLE",
    message: "CREDENTIAL_UNAVAILABLE",
  });
  expect(error instanceof CredentialMissing).toBe(missing);
  const item = " service dev.skillplane.client account test-key";
  if (platform === "linux") expect(asked()).toEqual(["lookup" + item, "search" + item]);
});

test("secret-tool: a key that is there is read with one question", async () => {
  const { asked } = secretProgram("linux", "echo test-value", "exit 9");
  await expect(new OsSecretStore().get("test-key")).resolves.toBe("test-value");
  expect(asked()).toHaveLength(1);
});

test("an API key never overwrites a sign-in that finished first", async () => {
  const { profiles, browser, secrets } = fixture();
  const set = profiles.secrets.set.bind(profiles.secrets);
  vi.spyOn(profiles.secrets, "set").mockImplementationOnce(async (k, v) => {
    await login(profiles, "work", browser);
    await set(k, v);
  });
  await expect(
    profiles.add("work", endpoint, "test-account", "test-api-token"),
  ).rejects.toMatchObject({ code: "PROFILE_IDENTITY_CONFLICT" });
  expect([...secrets.keys()].every((k) => k.startsWith("oauth-"))).toBe(true);
  expect(profiles.get("work", endpoint).auth).toBe("oauth");
});

/** A signed-in profile whose access key has run out, and the renewal answers. */
async function expired(answer: (renew: () => Promise<Response>) => Promise<Response>) {
  const context = fixture();
  await login(context.profiles, "work", context.browser);
  const profile = context.profiles.get("work", endpoint);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 3600000);
  const server = globalThis.fetch;
  const renewals = vi.fn(answer);
  vi.stubGlobal("fetch", (url: URL | string, init: RequestInit) =>
    renewals(() => server(url, init)),
  );
  const lock = "oauth-lock:oauth-" + profile.credentialRef;
  const takeOver = () => {
    clock.mockReturnValue(now + 3600000 + 120001);
    context.profiles.store.set(lock, { owner: "test-other", until: now + 7200000 });
  };
  return { ...context, profile, renewals, lock, takeOver };
}

test("an unreachable server and a refused sign-in are different errors", async () => {
  let answer = () => Promise.reject<Response>(new TypeError("fetch failed"));
  const { profiles, profile, secrets, renewals } = await expired(() => answer());
  const stored = [...secrets];
  const unreachable = [
    answer,
    async () => new Response("<html>test</html>", { status: 502 }),
    async () => new Response("<html>test</html>"),
    async () => Response.json({ error: "invalid_grant" }, { status: 503 }),
    async () => Response.json({ error: "temporarily_unavailable" }, { status: 429 }),
  ];
  for (answer of unreachable)
    await expect(accessToken(profiles, profile)).rejects.toMatchObject({
      code: "OAUTH_UNAVAILABLE",
      message: expect.stringContaining("Try again later"),
    });
  answer = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
  await expect(accessToken(profiles, profile)).rejects.toMatchObject({
    code: "OAUTH_REFUSED",
    message: expect.stringContaining("skillplane login work"),
  });
  expect(renewals).toHaveBeenCalledTimes(6);
  expect([...secrets]).toEqual(stored);
});

test("an expired sign-in without a network falls back to the cached skill", async () => {
  let offline = true;
  const { profiles, profile } = await expired(async () => {
    if (offline) throw new TypeError("fetch failed");
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  });
  const { store } = profiles;
  const project = join(store.root, "project");
  mkdirSync(project);
  const runtime = new Runtime(store);
  const { primary } = runtime.setup(project, "Personal", [
    { adapter: "generic", directory: "out", scope: "project", policy: resilient },
  ]);
  await runtime.provider(primary).create({
    slug: "example",
    name: "Example",
    description: "Example skill",
    instructions: "Read this document.",
    tags: [],
    assets: [],
    visibility: "private",
    idempotencyKey: "create-1",
  });
  const [record] = await runtime.sync(project);
  const hosted = new Runtime(
    store,
    () =>
      ({
        workspace: primary,
        versions: () => accessToken(profiles, profile),
      }) as unknown as WorkspaceProvider,
  );
  const id = record?.id ?? "";
  await expect(hosted.resolve(id)).resolves.toMatchObject({ source: "cached-cli" });
  await expect(hosted.resolve(id, { liveOnly: true })).rejects.toMatchObject({
    code: "OAUTH_UNAVAILABLE",
  });
  offline = false;
  await expect(hosted.resolve(id)).rejects.toMatchObject({ code: "OAUTH_REFUSED" });
});

test("a second process waits for the first and uses the key it stored", async () => {
  const { profiles, profile, renewals } = await expired(async (renew) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return renew();
  });
  const first = accessToken(profiles, profile);
  const second = accessToken(profiles, profile);
  expect(await Promise.all([first, second])).toEqual([
    "test-access-1",
    "test-access-1",
  ]);
  expect(renewals).toHaveBeenCalledTimes(1);
});

test("waiting for another process ends after a limited time", async () => {
  const { profiles, profile, renewals, lock } = await expired((renew) => renew());
  profiles.store.set(lock, { owner: "test-other", until: Date.now() + 120000 });
  sleeps.instant = true;
  onTestFinished(() => {
    sleeps.instant = false;
  });
  await expect(accessToken(profiles, profile)).rejects.toMatchObject({
    code: "OAUTH_BUSY",
  });
  expect(renewals).not.toHaveBeenCalled();
});

test("a process that lost its lease does not send its renewal", async () => {
  const { profiles, profile, renewals, secrets, takeOver } = await expired((renew) =>
    renew(),
  );
  const stored = [...secrets];
  const get = profiles.secrets.get.bind(profiles.secrets);
  let reads = 0;
  vi.spyOn(profiles.secrets, "get").mockImplementation(async (k) => {
    // The second read happens inside the lease.
    if (++reads === 2) takeOver();
    return get(k);
  });
  await expect(accessToken(profiles, profile)).rejects.toMatchObject({
    code: "OAUTH_BUSY",
  });
  expect(renewals).not.toHaveBeenCalled();
  expect([...secrets]).toEqual(stored);
});

test("a process that lost its lease does not store its result", async () => {
  const context = await expired(async (renew) => {
    const response = await renew();
    context.takeOver();
    context.secrets.set("oauth-" + context.profile.credentialRef, "test-other-result");
    return response;
  });
  const { profiles, profile, secrets, lock } = context;
  await expect(accessToken(profiles, profile)).rejects.toMatchObject({
    code: "OAUTH_BUSY",
  });
  expect([...secrets.values()]).toEqual(["test-other-result"]);
  expect(profiles.store.get(lock)).toMatchObject({ owner: "test-other" });
});

test("a lease that ran out but was not taken still stores the new key", async () => {
  const context = await expired(async (renew) => {
    const response = await renew();
    vi.mocked(Date.now).mockReturnValue(Date.now() + 120001);
    return response;
  });
  expect(await accessToken(context.profiles, context.profile)).toBe("test-access-1");
  expect(await accessToken(context.profiles, context.profile)).toBe("test-access-1");
  expect(context.renewals).toHaveBeenCalledTimes(1);
});

test("sign-out ends a sign-in whose client the server no longer knows", async () => {
  const { profiles, browser, secrets } = fixture();
  await login(profiles, "work", browser);
  vi.stubGlobal("fetch", () =>
    Promise.resolve(Response.json({ error: "invalid_client" }, { status: 401 })),
  );
  expect(await logout(profiles, "work")).toEqual({ alias: "work", revoked: true });
  expect(secrets.size).toBe(0);
  expect(profiles.list()).toEqual([]);
});

test("sign-out keeps the sign-in after any other refusal", async () => {
  const { profiles, browser, secrets } = fixture();
  await login(profiles, "work", browser);
  const stored = [...secrets];
  const unknown = { error: "invalid_client" };
  for (const answer of [
    () => Response.json({ error: "invalid_request" }, { status: 400 }),
    () => Response.json({ error: "invalid_client_metadata" }, { status: 400 }),
    () => Response.json({ error: "temporarily_unavailable" }, { status: 429 }),
    () => new Response("invalid_client", { status: 401 }),
    () => Response.json(unknown, { status: 503 }),
  ]) {
    vi.stubGlobal("fetch", () => Promise.resolve(answer()));
    await expect(logout(profiles, "work")).rejects.toMatchObject({
      code: "LOGOUT_FAILED",
    });
  }
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")));
  await expect(logout(profiles, "work")).rejects.toMatchObject({
    code: "REQUEST_FAILED",
  });
  expect([...secrets]).toEqual(stored);
  expect(profiles.get("work", endpoint).auth).toBe("oauth");
});

test("sign-in and sign-out errors say what happened and what to do", async () => {
  const { profiles, browser, grants, secrets } = fixture();
  grants.deny = true;
  await expect(login(profiles, "work", browser)).rejects.toMatchObject({
    code: "LOGIN_DENIED",
    message:
      "The sign-in was cancelled in the browser. Run skillplane login again to sign in.",
  });
  grants.deny = false;
  await expect(
    login(profiles, "work", async (url) => {
      const callback = new URL(url.searchParams.get("redirect_uri") ?? "");
      callback.searchParams.set("state", url.searchParams.get("state") ?? "");
      callback.searchParams.set("error", "server_error");
      await browserFetch(callback);
    }),
  ).rejects.toMatchObject({
    code: "LOGIN_DENIED",
    message: "The server did not complete the sign-in. Run skillplane login again.",
  });
  await expect(
    login(profiles, "work", () => Promise.reject(new Error("spawn xdg-open ENOENT"))),
  ).rejects.toMatchObject({
    code: "LOGIN_FAILED",
    message:
      "The sign-in was not completed. Run skillplane login again, or skillplane login --no-browser to open the link yourself.",
  });
  const server = globalThis.fetch;
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")));
  await expect(login(profiles, "work", browser)).rejects.toMatchObject({
    code: "LOGIN_FAILED",
    message:
      "Could not reach the sign-in server. Try again later with skillplane login.",
  });
  vi.stubGlobal("fetch", server);
  await expect(logout(profiles, "work")).rejects.toMatchObject({
    code: "PROFILE_IDENTITY_CONFLICT",
    message:
      "There is no sign-in under the name work. Run skillplane profile list to see the saved names.",
  });
  await profiles.add("ci", endpoint, "test-account", "test-api-token");
  await expect(logout(profiles, "ci")).rejects.toMatchObject({
    code: "PROFILE_IDENTITY_CONFLICT",
    message:
      "The name ci belongs to an API key, so there is no browser sign-in to end.",
  });
  await login(profiles, "work", browser);
  const stored = [...secrets];
  grants.allowLogout = false;
  await expect(logout(profiles, "work")).rejects.toMatchObject({
    code: "LOGOUT_FAILED",
    message:
      "The server could not end the sign-in, so it is still saved. Try again later.",
  });
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")));
  await expect(logout(profiles, "work")).rejects.toMatchObject({
    code: "REQUEST_FAILED",
    message:
      "Could not reach the server, so the sign-in is still there. Try again later.",
  });
  expect([...secrets]).toEqual(stored);
  expect(profiles.get("work", endpoint).auth).toBe("oauth");
});
