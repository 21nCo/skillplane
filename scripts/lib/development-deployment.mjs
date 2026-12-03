import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import {
  buildVersionVariables,
  capture,
  captureWrangler,
  parseDirectPostgresUrl,
  requireEnvironment,
  requirePostHogProjectToken,
  requireSecretEnvironment,
  root,
  run,
  writeJsonAtomic,
} from "./production-deployment.mjs";

export const developmentIssuer = "https://skillplane-app.21n.dev";
export const developmentResource = "https://skillplane-mcp.21n.dev/mcp";
export const developmentBucket = "skillplane-skill-bundles-dev";
export const developmentPostHogHost = "https://us.i.posthog.com";
export const developmentPostHogProxyHost = "https://user-dev.skillplane.dev";
export const developmentStateDirectory = resolve(root, ".data", "development");

export const developmentWorkers = Object.freeze({
  app: {
    name: "skillplane-app-dev",
    host: "skillplane-app.21n.dev",
    directory: resolve(root, "app"),
    config: resolve(root, "app", "wrangler.development.generated.json"),
    template: resolve(root, "deployment", "wrangler", "app.development.json"),
    secrets: [
      "AUTHFN_SECRET",
      "OAUTH_TOKEN_PEPPER",
      "TURNSTILE_SECRET_KEY",
      "POSTHOG_PROJECT_TOKEN",
    ],
  },
  mcp: {
    name: "skillplane-mcp-dev",
    host: "skillplane-mcp.21n.dev",
    directory: resolve(root, "mcp"),
    config: resolve(root, "mcp", "wrangler.development.generated.json"),
    template: resolve(root, "deployment", "wrangler", "mcp.development.json"),
    secrets: ["OAUTH_TOKEN_PEPPER", "POSTHOG_PROJECT_TOKEN"],
  },
});

export function developmentPostHogProjectToken(value = process.env.PUBLIC_POSTHOG_KEY) {
  let token;
  try {
    token = requirePostHogProjectToken(value);
  } catch {
    throw new Error(
      "PUBLIC_POSTHOG_KEY must be a valid development PostHog project token",
    );
  }
  if (token === process.env.POSTHOG_PROJECT_TOKEN?.trim()) {
    throw new Error(
      "PUBLIC_POSTHOG_KEY must differ from production POSTHOG_PROJECT_TOKEN",
    );
  }
  return token;
}

export function requireDevelopmentHyperdriveId(
  value = process.env.CLOUDFLARE_DEV_HYPERDRIVE_ID,
) {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || !/^[a-f0-9]{32}$/u.test(normalized)) {
    throw new Error(
      "CLOUDFLARE_DEV_HYPERDRIVE_ID must be a 32-character Hyperdrive ID",
    );
  }
  if (normalized === process.env.CLOUDFLARE_HYPERDRIVE_ID?.trim().toLowerCase()) {
    throw new Error(
      "CLOUDFLARE_DEV_HYPERDRIVE_ID must differ from CLOUDFLARE_HYPERDRIVE_ID",
    );
  }
  return normalized;
}

export function developmentDatabase() {
  const parsed = parseDirectPostgresUrl(
    requireEnvironment("SKILLPLANE_DEV_DATABASE_URL"),
    "SKILLPLANE_DEV_DATABASE_URL",
  );
  const productionUrls = [
    // Retired configuration still identifies a production credential to reject.
    process.env.RAILWAY_DATABASE_URL?.trim(),
    process.env.SKILLPLANE_PRODUCTION_DATABASE_URL?.trim(),
    process.env.SKILLPLANE_PRODUCTION_MIGRATION_SOURCE_DATABASE_URL?.trim(),
  ].filter(Boolean);
  if (
    productionUrls.some(
      (productionUrl) =>
        parsed.fingerprint === parseDirectPostgresUrl(productionUrl).fingerprint,
    )
  ) {
    throw new Error("Development and production database identities must be different");
  }
  return parsed;
}

export function developmentSecrets() {
  const values = {
    AUTHFN_SECRET: requireSecretEnvironment("SKILLPLANE_DEV_AUTHFN_SECRET"),
    OAUTH_TOKEN_PEPPER: requireSecretEnvironment("SKILLPLANE_DEV_OAUTH_TOKEN_PEPPER"),
    POSTHOG_PROJECT_TOKEN: developmentPostHogProjectToken(),
    TURNSTILE_SECRET_KEY: requireSecretEnvironment(
      "SKILLPLANE_DEV_TURNSTILE_SECRET_KEY",
    ),
  };
  if (new Set(Object.values(values)).size !== Object.keys(values).length) {
    throw new Error("Development secrets must use independent values");
  }
  for (const [name, value] of Object.entries(values)) {
    const productionValue = process.env[name];
    if (productionValue !== undefined && value === productionValue) {
      throw new Error(`SKILLPLANE_DEV_${name} must differ from production ${name}`);
    }
  }
  return values;
}

export function developmentSiteKey() {
  const value = requireEnvironment("PUBLIC_DEV_TURNSTILE_SITE_KEY", {
    minimumLength: 10,
  });
  if (
    process.env.PUBLIC_TURNSTILE_SITE_KEY !== undefined &&
    value === process.env.PUBLIC_TURNSTILE_SITE_KEY
  ) {
    throw new Error(
      "PUBLIC_DEV_TURNSTILE_SITE_KEY must differ from production PUBLIC_TURNSTILE_SITE_KEY",
    );
  }
  return value;
}

const cloudflareAccountIdPattern = /^[a-f0-9]{32}$/iu;
export const developmentCloudflareTokenVariable = "SKILLPLANE_DEV_CLOUDFLARE_API_TOKEN";
// CI sets this from `vars.CLOUDFLARE_ACCOUNT_ID`, the account production
// releases deploy to; it is optional on an operator's machine.
export const releaseCloudflareAccountVariable =
  "SKILLPLANE_RELEASE_CLOUDFLARE_ACCOUNT_ID";
const cloudflareAccountsUrl = "https://api.cloudflare.com/client/v4/accounts";
const accountListingPageSize = 50;
const accountListingMaxPages = 20;

// Production account IDs mapped to the variable that named each one.
export function productionCloudflareAccounts() {
  const accounts = new Map([
    [
      requireEnvironment("SKILLPLANE_PRODUCTION_CLOUDFLARE_ACCOUNT_ID", {
        pattern: cloudflareAccountIdPattern,
      }).toLowerCase(),
      "SKILLPLANE_PRODUCTION_CLOUDFLARE_ACCOUNT_ID",
    ],
  ]);
  if (process.env[releaseCloudflareAccountVariable]?.trim()) {
    const releaseAccountId = requireEnvironment(releaseCloudflareAccountVariable, {
      pattern: cloudflareAccountIdPattern,
    }).toLowerCase();
    if (!accounts.has(releaseAccountId)) {
      accounts.set(releaseAccountId, releaseCloudflareAccountVariable);
    }
  }
  return accounts;
}

// Fails closed unless the development account is set and differs from the
// production accounts, so an over-scoped token cannot deploy dev Workers to 21n.
export function developmentCloudflareAccountId() {
  const accountId = requireEnvironment("CLOUDFLARE_ACCOUNT_ID", {
    pattern: cloudflareAccountIdPattern,
  }).toLowerCase();
  const variable = productionCloudflareAccounts().get(accountId);
  if (variable) {
    throw new Error(
      `CLOUDFLARE_ACCOUNT_ID must be the development account, not ${variable}`,
    );
  }
  return accountId;
}

function tokenScopeError(detail) {
  return new Error(`DEV_CLOUDFLARE_TOKEN_SCOPE: ${detail}`);
}

function listingError(reason, developmentAccountId) {
  return tokenScopeError(
    `could not list the Cloudflare accounts ${developmentCloudflareTokenVariable} can access (${reason}), so it cannot be verified as limited to the development account ${developmentAccountId} (CLOUDFLARE_ACCOUNT_ID); the development run stops`,
  );
}

// Names only a failure class, never the error message: a rejected header value
// would otherwise echo the token.
function requestFailure(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError")
    return "timed out";
  const code = error?.cause?.code ?? error?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/u.test(code)
    ? `request failed: ${code}`
    : "request failed";
}

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

// The listing is complete only when the accounts seen reach the documented
// `result_info.total_count`. Missing, invalid or contradictory totals, and a
// page that adds nothing while accounts remain, fail closed: an incomplete
// listing could hide a production account.
async function listCloudflareAccounts(token, developmentAccountId, fetchAccounts) {
  const fail = (reason) => listingError(reason, developmentAccountId);
  const accounts = new Set();
  let expectedTotal;
  for (let page = 1; page <= accountListingMaxPages; page += 1) {
    const url = new URL(cloudflareAccountsUrl);
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", String(accountListingPageSize));
    let response;
    try {
      response = await fetchAccounts(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw fail(requestFailure(error));
    }
    if (!response.ok) throw fail(`HTTP ${response.status}`);
    let body;
    try {
      body = await response.json();
    } catch {
      throw fail("the response was not JSON");
    }
    if (body?.success !== true || !Array.isArray(body.result)) {
      throw fail("the response was not a successful account list");
    }
    const seenBefore = accounts.size;
    for (const account of body.result) {
      const id = typeof account?.id === "string" ? account.id.toLowerCase() : "";
      if (!cloudflareAccountIdPattern.test(id)) {
        throw fail("the response contained an invalid account ID");
      }
      accounts.add(id);
    }
    const info = body.result_info;
    if (info?.count === undefined || info.total_count === undefined) {
      throw fail("the response omitted its pagination");
    }
    const totalPages = info.total_pages;
    if (
      !isCount(info.count) ||
      !isCount(info.total_count) ||
      (totalPages !== undefined && !isCount(totalPages))
    ) {
      throw fail("the response had invalid pagination");
    }
    expectedTotal ??= info.total_count;
    if (
      info.count !== body.result.length ||
      info.total_count !== expectedTotal ||
      accounts.size > expectedTotal
    ) {
      throw fail("the response had inconsistent pagination");
    }
    const complete = accounts.size === expectedTotal;
    // `total_pages` is undocumented; when present it must agree with the total.
    if (totalPages !== undefined && complete !== page >= totalPages) {
      throw fail("the response had inconsistent pagination");
    }
    if (complete) return [...accounts];
    if (accounts.size === seenBefore) {
      throw fail("a page added no accounts before the reported total");
    }
  }
  throw fail(`more than ${accountListingMaxPages} pages of accounts`);
}

// Development tokens must be single-account: the listing must be exactly the
// pinned development account, even when another listed account is harmless.
export function assertDevelopmentCloudflareAccountScope(
  accounts,
  developmentAccountId,
  productionAccounts,
) {
  const listed = accounts.length > 0 ? accounts.join(", ") : "none";
  const refuse = (detail) =>
    tokenScopeError(
      `${developmentCloudflareTokenVariable} ${detail}; a development token must access only the development account ${developmentAccountId} (CLOUDFLARE_ACCOUNT_ID). Accessible accounts: ${listed}`,
    );
  const production = accounts.filter((id) => productionAccounts.has(id));
  if (production.length > 0) {
    throw refuse(
      `can access the production account ${production
        .map((id) => `${id} (${productionAccounts.get(id)})`)
        .join(", ")}`,
    );
  }
  const others = accounts.filter((id) => id !== developmentAccountId);
  if (others.length > 0) {
    throw refuse(
      `can access an account other than the development account: ${others.join(", ")}`,
    );
  }
  if (accounts.length !== 1) throw refuse("cannot access the development account");
}

// The shared first step of every development deploy, migration and smoke
// command: it refuses a token that can reach any account but the pinned
// development account, before any render, Wrangler or database call. There is
// no skip: a listing that fails stops the run.
export async function verifiedDevelopmentCloudflareEnvironment(options = {}) {
  const environment = developmentCloudflareEnvironment();
  const token = environment.CLOUDFLARE_API_TOKEN;
  try {
    const accounts = await listCloudflareAccounts(
      token,
      environment.CLOUDFLARE_ACCOUNT_ID,
      options.fetch ?? globalThis.fetch,
    );
    assertDevelopmentCloudflareAccountScope(
      accounts,
      environment.CLOUDFLARE_ACCOUNT_ID,
      productionCloudflareAccounts(),
    );
  } catch (error) {
    // Defense in depth: every message above is built without the token.
    if (typeof error?.message === "string" && error.message.includes(token)) {
      throw tokenScopeError(
        `${developmentCloudflareTokenVariable} account verification failed`,
      );
    }
    throw error;
  }
  return environment;
}

export function developmentCloudflareEnvironment() {
  const token = requireSecretEnvironment(developmentCloudflareTokenVariable);
  for (const name of ["CLOUDFLARE_API_TOKEN"]) {
    if (process.env[name] !== undefined && token === process.env[name]) {
      throw new Error(`SKILLPLANE_DEV_CLOUDFLARE_API_TOKEN must differ from ${name}`);
    }
  }
  const environment = {
    ...process.env,
    CLOUDFLARE_API_TOKEN: token,
    CLOUDFLARE_ACCOUNT_ID: developmentCloudflareAccountId(),
  };
  for (const name of [
    "SKILLPLANE_DEV_CLOUDFLARE_API_TOKEN",
    "SKILLPLANE_DEV_AUTHFN_SECRET",
    "SKILLPLANE_DEV_OAUTH_TOKEN_PEPPER",
    "SKILLPLANE_DEV_TURNSTILE_SECRET_KEY",
    "SKILLPLANE_DEV_DATABASE_URL",
    "SKILLPLANE_DEV_CONTROL_DATABASE_URL",
    "SKILLPLANE_DEV_USEAST_DATABASE_URL",
    "SKILLPLANE_DEV_EUWEST_DATABASE_URL",
    "SKILLPLANE_DEV_WORKSPACE_ROUTING_SECRET",
    "SKILLPLANE_DEV_BACKUP_ENCRYPTION_KEY",
    "PUBLIC_POSTHOG_KEY",
    "PUBLIC_POSTHOG_HOST",
    "POSTHOG_PROJECT_TOKEN",
    "POSTHOG_HOST",
    "RAILWAY_DATABASE_URL",
    "SKILLPLANE_PRODUCTION_DATABASE_URL",
    "SKILLPLANE_PRODUCTION_MIGRATION_SOURCE_DATABASE_URL",
    "SKILLPLANE_PRODUCTION_R2_READ_TOKEN",
    "AUTHFN_SECRET",
    "OAUTH_TOKEN_PEPPER",
    "TURNSTILE_SECRET_KEY",
    "CLOUDFLARE_API_KEY",
    "CLOUDFLARE_EMAIL",
  ]) {
    Reflect.deleteProperty(environment, name);
  }
  return environment;
}

export function productionBundleReadEnvironment() {
  const token = requireSecretEnvironment("SKILLPLANE_PRODUCTION_R2_READ_TOKEN");
  if (token === process.env.SKILLPLANE_DEV_CLOUDFLARE_API_TOKEN) {
    throw new Error(
      "SKILLPLANE_PRODUCTION_R2_READ_TOKEN must differ from the development Cloudflare token",
    );
  }
  // Production bundles live in the production account; the shared environment's
  // CLOUDFLARE_ACCOUNT_ID selects the development account, so pin the source here.
  const accountId = requireEnvironment("SKILLPLANE_PRODUCTION_CLOUDFLARE_ACCOUNT_ID", {
    pattern: cloudflareAccountIdPattern,
  }).toLowerCase();
  const environment = {
    ...process.env,
    CLOUDFLARE_API_TOKEN: token,
    CLOUDFLARE_ACCOUNT_ID: accountId,
  };
  for (const name of [
    "SKILLPLANE_PRODUCTION_R2_READ_TOKEN",
    "SKILLPLANE_PRODUCTION_CLOUDFLARE_ACCOUNT_ID",
    "SKILLPLANE_DEV_CLOUDFLARE_API_TOKEN",
    "SKILLPLANE_DEV_AUTHFN_SECRET",
    "SKILLPLANE_DEV_OAUTH_TOKEN_PEPPER",
    "SKILLPLANE_DEV_TURNSTILE_SECRET_KEY",
    "SKILLPLANE_DEV_DATABASE_URL",
    "RAILWAY_DATABASE_URL",
    "SKILLPLANE_PRODUCTION_DATABASE_URL",
    "SKILLPLANE_PRODUCTION_MIGRATION_SOURCE_DATABASE_URL",
    "CLOUDFLARE_API_KEY",
    "CLOUDFLARE_EMAIL",
  ]) {
    Reflect.deleteProperty(environment, name);
  }
  return environment;
}

export async function renderDevelopmentConfigs(options = {}) {
  const hyperdriveId = requireDevelopmentHyperdriveId(options.hyperdriveId);
  const siteKey = options.siteKey ?? developmentSiteKey();
  const postHogProjectToken =
    options.postHogProjectToken ?? developmentPostHogProjectToken();
  const buildVariables = buildVersionVariables();
  const rendered = {};
  for (const [kind, worker] of Object.entries(developmentWorkers)) {
    const template = JSON.parse(await readFile(worker.template, "utf8"));
    const config = {
      ...template,
      $schema: options.absoluteEntryPaths
        ? resolve(root, "node_modules", "wrangler", "config-schema.json")
        : "../node_modules/wrangler/config-schema.json",
      ...(options.absoluteEntryPaths
        ? {
            main: resolve(worker.directory, template.main),
            ...(template.assets
              ? {
                  assets: {
                    ...template.assets,
                    directory: resolve(worker.directory, template.assets.directory),
                  },
                }
              : {}),
          }
        : {}),
      hyperdrive: [{ binding: "HYPERDRIVE", id: hyperdriveId }],
      vars: {
        ...template.vars,
        ...buildVariables,
        POSTHOG_HOST: developmentPostHogHost,
        ...(kind === "app"
          ? {
              PUBLIC_TURNSTILE_SITE_KEY: siteKey,
              PUBLIC_POSTHOG_KEY: postHogProjectToken,
              PUBLIC_POSTHOG_HOST: developmentPostHogProxyHost,
            }
          : {}),
      },
    };
    assertDevelopmentConfig(kind, config, hyperdriveId, postHogProjectToken);
    if (options.write !== false) {
      await writeJsonAtomic(options.outputPaths?.[kind] ?? worker.config, config, {
        mode: 0o600,
      });
    }
    rendered[kind] = config;
  }
  return { ok: true, environment: "development", hyperdriveId, configs: rendered };
}

export function assertDevelopmentConfig(
  kind,
  config,
  hyperdriveId,
  postHogProjectToken = developmentPostHogProjectToken(),
) {
  const worker = developmentWorkers[kind];
  if (
    !worker ||
    config.name !== worker.name ||
    config.workers_dev !== false ||
    config.routes?.length !== 1 ||
    config.routes[0]?.pattern !== worker.host ||
    config.routes[0]?.custom_domain !== true ||
    config.r2_buckets?.[0]?.bucket_name !== developmentBucket ||
    config.hyperdrive?.[0]?.id !== hyperdriveId ||
    config.vars?.RUNTIME_ENV !== "preview" ||
    config.vars?.OAUTH_ISSUER !== developmentIssuer ||
    config.vars?.OAUTH_RESOURCE !== developmentResource ||
    "DATABASE_URL" in (config.vars ?? {})
  ) {
    throw new Error(`The ${kind} development configuration is not isolated`);
  }
  if (
    kind === "app" &&
    (config.vars?.AUTH_MODE !== "otp" ||
      config.vars?.TURNSTILE_ALLOWED_HOSTNAMES !== worker.host ||
      config.send_email?.[0]?.name !== "SEND_EMAIL")
  ) {
    throw new Error("The app development authentication bindings are incomplete");
  }
  if (
    kind === "app" &&
    (config.vars?.PUBLIC_POSTHOG_KEY !== postHogProjectToken ||
      config.vars?.PUBLIC_POSTHOG_HOST !== developmentPostHogProxyHost)
  ) {
    throw new Error("The app development PostHog bindings are incomplete");
  }
  if (config.vars?.POSTHOG_HOST !== developmentPostHogHost) {
    throw new Error("The Worker development PostHog host is incomplete");
  }
  if (kind === "mcp" && config.send_email !== undefined) {
    throw new Error("The MCP development Worker must not receive email bindings");
  }
}

function parseHyperdrive(output) {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start === -1 || end < start)
    throw new Error("Hyperdrive lookup returned invalid JSON");
  return JSON.parse(output.slice(start, end + 1));
}

export function verifyDevelopmentHyperdrive(
  database = developmentDatabase(),
  options = {},
) {
  const id = requireDevelopmentHyperdriveId(
    options.hyperdriveId ?? process.env.CLOUDFLARE_DEV_HYPERDRIVE_ID,
  );
  const record = parseHyperdrive(
    captureWrangler(["hyperdrive", "get", id], options).stdout,
  );
  const origin = record.origin ?? {};
  if (
    record.id !== id ||
    origin.host?.toLowerCase() !== database.identity.host ||
    String(origin.port ?? "5432") !== database.identity.port ||
    origin.database !== database.identity.database ||
    record.caching?.disabled !== true
  ) {
    throw new Error(
      "The development Hyperdrive does not match the isolated dev database",
    );
  }
  return { id, databaseFingerprint: database.fingerprint, queryCacheDisabled: true };
}

function bucketNames(output) {
  return [...output.matchAll(/^name:\s+([^\s]+)\s*$/gmu)].map((match) => match[1]);
}

export function ensureDevelopmentBucket(options = {}) {
  return ensurePrivateDevelopmentBucket(developmentBucket, options);
}

export function ensurePrivateDevelopmentBucket(bucketName, options = {}) {
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(bucketName)) {
    throw new Error("The development R2 bucket name is invalid");
  }
  const listed = captureWrangler(["r2", "bucket", "list"], options).stdout;
  let created = false;
  if (!bucketNames(listed).includes(bucketName)) {
    run("pnpm", ["exec", "wrangler", "r2", "bucket", "create", bucketName], {
      env: options.env,
    });
    created = true;
  }
  const privacy = assertPrivateDevelopmentBucket(
    captureWrangler(["r2", "bucket", "dev-url", "get", bucketName], options).stdout,
    captureWrangler(["r2", "bucket", "domain", "list", bucketName], options).stdout,
  );
  return { name: bucketName, created, ...privacy };
}

export function assertPrivateDevelopmentBucket(devUrl, domains) {
  if (!/public access .* is disabled/iu.test(devUrl)) {
    throw new Error("The development R2 r2.dev URL must remain disabled");
  }
  if (!/no custom domains/iu.test(domains)) {
    throw new Error("The development R2 bucket must not expose a custom domain");
  }
  return { private: true, r2DevDisabled: true, customDomainCount: 0 };
}

async function withDevelopmentSecrets(kind, operation) {
  const all = developmentSecrets();
  const secrets = Object.fromEntries(
    developmentWorkers[kind].secrets.map((name) => [name, all[name]]),
  );
  const path = resolve(
    developmentStateDirectory,
    `secrets-${kind}-${randomUUID()}.json`,
  );
  await writeJsonAtomic(path, secrets, { mode: 0o600 });
  try {
    return await operation(path);
  } finally {
    await unlink(path).catch(() => undefined);
  }
}

export async function deployDevelopment(options = {}) {
  const cloudflareEnvironment = await verifiedDevelopmentCloudflareEnvironment(options);
  const commit = capture("git", ["rev-parse", "HEAD"]).stdout.trim();
  const changes = capture("git", [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
  ]).stdout.trim();
  if (changes)
    throw new Error("Development deployment requires a committed clean worktree");
  const database = developmentDatabase();
  await renderDevelopmentConfigs();
  const hyperdrive = verifyDevelopmentHyperdrive(database, {
    env: cloudflareEnvironment,
  });
  const bucket = ensureDevelopmentBucket({ env: cloudflareEnvironment });
  const buildEnvironment = { ...cloudflareEnvironment };
  delete buildEnvironment.CLOUDFLARE_API_TOKEN;
  // The pinned brand files are git-ignored outputs no cached build restores; Wrangler bundles them from source.
  run("pnpm", ["brand"], {
    env: buildEnvironment,
    failureMessage: "Pinned Skillplane brand files could not be written",
  });
  run("pnpm", ["build"], {
    env: buildEnvironment,
    failureMessage: "Development monorepo build failed",
  });
  const deployed = {};
  for (const [kind, worker] of Object.entries(developmentWorkers)) {
    deployed[kind] = await withDevelopmentSecrets(kind, async (secretFile) => {
      run(
        "pnpm",
        [
          "exec",
          "wrangler",
          "deploy",
          "--config",
          worker.config,
          "--strict",
          "--secrets-file",
          secretFile,
          "--message",
          `Skillplane development ${commit.slice(0, 12)}`,
        ],
        {
          cwd: worker.directory,
          env: cloudflareEnvironment,
          failureMessage: `${worker.name} deployment failed`,
        },
      );
      return { worker: worker.name, host: worker.host };
    });
  }
  return {
    ok: true,
    environment: "development",
    commit,
    database: database.fingerprint,
    hyperdrive,
    bucket,
    workers: deployed,
  };
}
