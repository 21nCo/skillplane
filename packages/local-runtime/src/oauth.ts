import { McpFnOAuthClientProvider } from "@mcpfn/auth";
import {
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { z } from "zod";
import { RuntimeError, safeName } from "./contracts.js";
import type { AccountProfile, Profiles } from "./profiles.js";

// Hosted login only. A project cannot choose an issuer or redirect token requests.
const issuer = "https://app.skillplane.dev";
const endpoint = "https://mcp.skillplane.dev/mcp";
const resource = new URL(endpoint);
const scope = "skills:read";
const metadata = {
  issuer,
  authorization_endpoint: issuer + "/auth/oauth/authorize",
  token_endpoint: issuer + "/auth/oauth/token",
  registration_endpoint: issuer + "/auth/oauth/register",
  revocation_endpoint: issuer + "/auth/oauth/revoke",
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
};
const fetchFn: typeof fetch = (url, init) =>
  fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15000) });
const tokens = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  token_type: z.string().regex(/^bearer$/i),
  scope: z.literal(scope),
});
const session = z.object({
  clientId: z.string().min(1),
  expiresAt: z.number(),
  tokens,
});
type Session = z.infer<typeof session>;

async function openBrowser(url: URL) {
  const program = process.platform === "darwin" ? "/usr/bin/open" : "xdg-open";
  const child = spawn(program, [url.href], { detached: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => {
    // xdg-open may stay in the foreground for as long as the browser runs.
    const timer = setTimeout(resolve, 5000);
    child.once("error", reject);
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new RuntimeError("BROWSER_UNAVAILABLE", "Use login --no-browser."));
    });
  });
  child.unref();
}

async function authorize(open: (url: URL) => Promise<void>): Promise<Session> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new RuntimeError("LOGIN_CALLBACK_UNAVAILABLE");
    const host = "127.0.0.1:" + String(address.port);
    const redirectUrl = "http://" + host + "/callback";
    const provider = new McpFnOAuthClientProvider({
      redirectUrl,
      openAuthorization: open,
      clientMetadata: {
        client_name: "Skillplane CLI",
        redirect_uris: [redirectUrl],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope,
      },
    });
    const clientInformation = await registerClient(issuer, {
      metadata,
      clientMetadata: provider.clientMetadata,
      scope,
      fetchFn,
    });
    await provider.saveClientInformation(clientInformation);
    const state = await provider.state();
    const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
      metadata,
      clientInformation,
      redirectUrl,
      scope,
      state,
      resource,
    });
    await provider.saveCodeVerifier(codeVerifier);
    const callback = new Promise<URLSearchParams>((resolve) => {
      let used = false;
      server.on("request", (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        const params = new URLSearchParams(req.url?.slice("/callback?".length));
        if (
          used ||
          req.method !== "GET" ||
          req.headers.host !== host ||
          !req.url?.startsWith("/callback?") ||
          params.getAll("state").length !== 1 ||
          params.get("state") !== state ||
          (params.has("iss") && params.get("iss") !== issuer)
        ) {
          res.writeHead(400).end("Invalid login callback.");
          return;
        }
        used = true;
        res.end("Return to Skillplane CLI to check the sign-in result.");
        resolve(params);
      });
    });
    await provider.redirectToAuthorization(authorizationUrl);
    let timer: NodeJS.Timeout | undefined;
    const params = await Promise.race([
      callback,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new RuntimeError("LOGIN_TIMEOUT", "Run skillplane login again.")),
          300000,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    await provider.validateAuthorizationState(params.get("state") ?? undefined);
    const authorizationCode = params.get("code");
    if (params.has("error") || !authorizationCode || params.getAll("code").length !== 1)
      throw new RuntimeError("LOGIN_DENIED");
    const result = tokens.parse(
      await exchangeAuthorization(issuer, {
        metadata,
        clientInformation,
        authorizationCode,
        codeVerifier: await provider.codeVerifier(),
        redirectUri: redirectUrl,
        resource,
        fetchFn,
      }),
    );
    return {
      clientId: clientInformation.client_id,
      tokens: result,
      expiresAt: Date.now() + result.expires_in * 1000,
    };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

function key(profile: AccountProfile) {
  if (profile.auth !== "oauth" || profile.endpoint !== endpoint)
    throw new RuntimeError("PROFILE_IDENTITY_CONFLICT");
  return "oauth-" + profile.credentialRef;
}
async function save(profiles: Profiles, profile: AccountProfile, data: Session) {
  const value = Buffer.from(JSON.stringify(data)).toString("base64url");
  await profiles.secrets.set(key(profile), value);
  if ((await profiles.secrets.get(key(profile))) !== value)
    throw new RuntimeError("CREDENTIAL_WRITE_FAILED");
}
async function read(profiles: Profiles, profile: AccountProfile) {
  const value = await profiles.secrets.get(key(profile));
  const saved = session.parse(JSON.parse(Buffer.from(value, "base64url").toString()));
  if (saved.clientId !== profile.accountId)
    throw new RuntimeError("PROFILE_IDENTITY_CONFLICT");
  return saved;
}

async function revoke(saved: Session) {
  const response = await fetchFn(metadata.revocation_endpoint, {
    method: "POST",
    body: new URLSearchParams({
      client_id: saved.clientId,
      token: saved.tokens.refresh_token,
      token_type_hint: "refresh_token",
    }),
  });
  if (!response.ok) throw new RuntimeError("LOGOUT_FAILED");
}

export async function login(profiles: Profiles, alias = "default", open = openBrowser) {
  safeName.parse(alias);
  // Signing in again replaces an OAuth session, even one whose credential is gone.
  const previous = profiles.store.get<AccountProfile>("profile:" + alias);
  if (previous && previous.auth !== "oauth")
    throw new RuntimeError("PROFILE_EXISTS", "Use another alias.");
  const data = await authorize(open).catch((error: unknown) => {
    if (error instanceof RuntimeError) throw error;
    throw new RuntimeError("LOGIN_FAILED", "Could not complete browser authorization.");
  });
  const profile: AccountProfile = {
    alias,
    endpoint,
    auth: "oauth",
    accountId: data.clientId,
    credentialRef: randomUUID(),
  };
  try {
    await save(profiles, profile, data);
    const install = () =>
      profiles.store.transaction(() => {
        const current = profiles.store.get<AccountProfile>("profile:" + alias);
        if (current?.credentialRef !== previous?.credentialRef)
          throw new RuntimeError("PROFILE_EXISTS");
        profiles.store.set("profile:" + alias, profile);
      });
    if (previous)
      await exclusive(profiles, previous, async () => {
        install();
        await read(profiles, previous)
          .then(revoke)
          .catch(() => undefined);
        await profiles.secrets.delete(key(previous)).catch(() => undefined);
      });
    else install();
  } catch (error) {
    await revoke(data).catch(() => undefined);
    await profiles.secrets.delete(key(profile)).catch(() => undefined);
    throw error;
  }
  return { alias, endpoint, scope };
}

// Refresh tokens rotate. Serialize refresh and logout across foreground and
// launchd processes, then re-read the Keychain item inside the lease.
async function exclusive<T>(
  profiles: Profiles,
  profile: AccountProfile,
  work: () => Promise<T>,
) {
  const lock = "oauth-lock:" + key(profile);
  const owner = randomUUID();
  profiles.store.transaction(() => {
    if (profiles.get(profile.alias, endpoint).credentialRef !== profile.credentialRef)
      throw new RuntimeError("PROFILE_IDENTITY_CONFLICT");
    const holder = profiles.store.get<{ until: number }>(lock);
    if (holder && holder.until > Date.now()) throw new RuntimeError("OAUTH_BUSY");
    profiles.store.set(lock, { owner, until: Date.now() + 120000 });
  });
  try {
    return await work();
  } finally {
    profiles.store.transaction(() => {
      if (profiles.store.get<{ owner: string }>(lock)?.owner === owner)
        profiles.store.delete(lock);
    });
  }
}

export async function accessToken(profiles: Profiles, profile: AccountProfile) {
  const current = await read(profiles, profile);
  if (current.expiresAt > Date.now() + 60000) return current.tokens.access_token;
  return exclusive(profiles, profile, async () => {
    const saved = await read(profiles, profile);
    if (saved.expiresAt > Date.now() + 60000) return saved.tokens.access_token;
    const refreshed = await refreshAuthorization(issuer, {
      metadata,
      clientInformation: {
        client_id: saved.clientId,
        token_endpoint_auth_method: "none",
      },
      refreshToken: saved.tokens.refresh_token,
      resource,
      fetchFn,
    })
      .then((value) => tokens.parse(value))
      .catch(() => {
        throw new RuntimeError(
          "OAUTH_REFRESH_FAILED",
          "Check connectivity or sign in again.",
        );
      });
    await save(profiles, profile, {
      clientId: saved.clientId,
      tokens: refreshed,
      expiresAt: Date.now() + refreshed.expires_in * 1000,
    });
    return refreshed.access_token;
  });
}

export async function logout(profiles: Profiles, alias = "default") {
  const profile = profiles.get(alias, endpoint);
  return exclusive(profiles, profile, async () => {
    await revoke(await read(profiles, profile));
    await profiles.secrets.delete(key(profile));
    profiles.store.delete("profile:" + alias);
    return { alias, revoked: true };
  });
}
