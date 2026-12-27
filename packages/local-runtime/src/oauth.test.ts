import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { expect, test, vi, onTestFinished } from "vitest";
import { LocalStore } from "./store.js";
import { Profiles } from "./profiles.js";
import { accessToken, login, logout } from "./oauth.js";
import { CloudWorkspaceProvider } from "./cloud-provider.js";

const endpoint = "https://mcp.skillplane.dev/mcp";
const browserFetch = globalThis.fetch;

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

test("an API key never overwrites a sign-in that finished first", async () => {
  const { profiles, browser } = fixture();
  const set = profiles.secrets.set.bind(profiles.secrets);
  vi.spyOn(profiles.secrets, "set").mockImplementationOnce(async (k, v) => {
    await login(profiles, "work", browser);
    await set(k, v);
  });
  await expect(
    profiles.add("work", endpoint, "test-account", "test-api-token"),
  ).rejects.toMatchObject({ code: "PROFILE_IDENTITY_CONFLICT" });
  expect(profiles.get("work", endpoint).auth).toBe("oauth");
});
