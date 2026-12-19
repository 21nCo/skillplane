import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  developmentBucket,
  verifiedDevelopmentCloudflareEnvironment,
} from "./lib/development-deployment.mjs";
import {
  accountListing,
  developmentAccountId,
  developmentToken,
  otherAccountId,
  productionAccountId,
  releaseAccountId,
  withDevelopmentCloudflare,
} from "./lib/cloudflare-accounts-fixture.mjs";
import { deployDevelopment } from "./deploy-development.mjs";
import { deployDevelopmentTopology } from "./deploy-development-topology.mjs";
import { migrateDevelopment } from "./migrate-development.mjs";
import { migrateDevelopmentTopology } from "./migrate-development-topology.mjs";
import { prepareDevelopmentTopologyDatabases } from "./prepare-development-topology-databases.mjs";
import { reconcileDevelopmentBundles } from "./reconcile-development-bundles.mjs";
import { smokeDevelopment } from "./smoke-development.mjs";
import { testDevelopmentOAuth } from "./test-development-oauth.mjs";

const scopeRefusal =
  /^DEV_CLOUDFLARE_TOKEN_SCOPE: SKILLPLANE_DEV_CLOUDFLARE_API_TOKEN /u;
const listingRefusal =
  /^DEV_CLOUDFLARE_TOKEN_SCOPE: could not list the Cloudflare accounts SKILLPLANE_DEV_CLOUDFLARE_API_TOKEN can access \(/u;

function preflight(fetch, environment = {}) {
  return withDevelopmentCloudflare({ fetch, environment }, () =>
    verifiedDevelopmentCloudflareEnvironment(),
  );
}

async function refusal(fetch, environment) {
  let caught;
  await preflight(fetch, environment).catch((error) => {
    caught = error;
  });
  assert.ok(caught instanceof Error, "the preflight must refuse");
  assert.ok(!caught.message.includes(developmentToken), caught.message);
  assert.ok(!String(caught.stack).includes(developmentToken));
  return caught.message;
}

function failingFetch(response) {
  return async () => (typeof response === "function" ? response() : response);
}

describe("development Cloudflare token account preflight", () => {
  it("passes a token that can access only the development account", async () => {
    const calls = [];
    const environment = await preflight(accountListing([developmentAccountId], calls), {
      // A different ambient production token is never the one sent.
      CLOUDFLARE_API_TOKEN: "production-cloudflare-api-token-material-1234567890",
      SKILLPLANE_RELEASE_CLOUDFLARE_ACCOUNT_ID: releaseAccountId,
    });
    assert.equal(environment.CLOUDFLARE_API_TOKEN, developmentToken);
    assert.equal(environment.CLOUDFLARE_ACCOUNT_ID, developmentAccountId);
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      "https://api.cloudflare.com/client/v4/accounts?page=1&per_page=50",
    );
    assert.equal(calls[0].authorization, `Bearer ${developmentToken}`);
  });

  it("accepts the pinned account in any letter case", async () => {
    await preflight(accountListing([developmentAccountId.toUpperCase()]), {
      CLOUDFLARE_ACCOUNT_ID: developmentAccountId.toUpperCase(),
    });
  });

  for (const [label, pages, environment, expected] of [
    [
      "a production-only token",
      [productionAccountId],
      {},
      `can access the production account ${productionAccountId} (SKILLPLANE_PRODUCTION_CLOUDFLARE_ACCOUNT_ID)`,
    ],
    [
      "a development and production token",
      [developmentAccountId, productionAccountId],
      {},
      `can access the production account ${productionAccountId} (SKILLPLANE_PRODUCTION_CLOUDFLARE_ACCOUNT_ID)`,
    ],
    [
      "a token that can access the production release account",
      [developmentAccountId, releaseAccountId],
      { SKILLPLANE_RELEASE_CLOUDFLARE_ACCOUNT_ID: releaseAccountId },
      `can access the production account ${releaseAccountId} (SKILLPLANE_RELEASE_CLOUDFLARE_ACCOUNT_ID)`,
    ],
    [
      "a production account listed on a later page",
      [[developmentAccountId], [productionAccountId]],
      {},
      `can access the production account ${productionAccountId} (SKILLPLANE_PRODUCTION_CLOUDFLARE_ACCOUNT_ID)`,
    ],
    [
      "a development and other-account token",
      [developmentAccountId, otherAccountId],
      {},
      `can access an account other than the development account: ${otherAccountId}`,
    ],
    [
      "a token for one unrelated account",
      [otherAccountId],
      {},
      `can access an account other than the development account: ${otherAccountId}`,
    ],
    [
      "a token that can access no account",
      [],
      {},
      "cannot access the development account",
    ],
  ]) {
    it(`refuses ${label}`, async () => {
      const message = await refusal(accountListing(pages), environment);
      assert.match(message, scopeRefusal);
      assert.ok(message.includes(expected), message);
      assert.ok(
        message.includes(
          `must access only the development account ${developmentAccountId} (CLOUDFLARE_ACCOUNT_ID)`,
        ),
        message,
      );
      const listed = pages.flat();
      assert.ok(
        message.endsWith(
          `Accessible accounts: ${listed.length > 0 ? listed.join(", ") : "none"}`,
        ),
        message,
      );
    });
  }

  it("refuses CLOUDFLARE_ACCOUNT_ID set to the release account before listing", async () => {
    const calls = [];
    await assert.rejects(
      preflight(accountListing([releaseAccountId], calls), {
        CLOUDFLARE_ACCOUNT_ID: releaseAccountId,
        SKILLPLANE_RELEASE_CLOUDFLARE_ACCOUNT_ID: releaseAccountId.toUpperCase(),
      }),
      /^Error: CLOUDFLARE_ACCOUNT_ID must be the development account, not SKILLPLANE_RELEASE_CLOUDFLARE_ACCOUNT_ID$/u,
    );
    await assert.rejects(
      preflight(accountListing([developmentAccountId], calls), {
        SKILLPLANE_RELEASE_CLOUDFLARE_ACCOUNT_ID: "not-an-account-id",
      }),
      /SKILLPLANE_RELEASE_CLOUDFLARE_ACCOUNT_ID has an invalid format/u,
    );
    assert.equal(calls.length, 0);
  });

  const json = (body, status = 200) => Response.json(body, { status });
  const fullPage = Array.from({ length: 50 }, () => ({ id: developmentAccountId }));
  // A successful listing page with documented `result_info`, overridden per case.
  const page = (ids, info = {}) => ({
    success: true,
    result: ids.map((id) => ({ id })),
    result_info: { page: 1, per_page: 50, count: ids.length, ...info },
  });
  const pagedFetch = (bodies) => async (url) =>
    json(bodies[Number(new URL(String(url)).searchParams.get("page")) - 1]);

  it("walks pages until the accounts seen reach total_count", async () => {
    const calls = [];
    const message = await refusal(
      accountListing([[developmentAccountId], [otherAccountId]], calls),
    );
    assert.ok(
      message.includes(
        `can access an account other than the development account: ${otherAccountId}`,
      ),
      message,
    );
    assert.deepEqual(
      calls.map(({ url }) => new URL(url).searchParams.get("page")),
      ["1", "2"],
    );
  });

  it("passes a development-only listing whose total_pages agrees", async () => {
    const calls = [];
    const listing = failingFetch(
      json(page([developmentAccountId], { total_count: 1, total_pages: 1 })),
    );
    await preflight(async (...request) => {
      calls.push(request);
      return listing();
    });
    assert.equal(calls.length, 1);
  });

  for (const [label, fetch, reason] of [
    ["an HTTP error", failingFetch(json({ success: false }, 403)), "HTTP 403"],
    [
      "a network error",
      async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }),
        });
      },
      "request failed: ENOTFOUND",
    ],
    [
      "a rejected header that echoes the token",
      async () => {
        throw new TypeError(`Headers.append: "Bearer ${developmentToken}" is invalid`);
      },
      "request failed",
    ],
    [
      "a timeout",
      async () => {
        throw new DOMException("The operation was aborted", "TimeoutError");
      },
      "timed out",
    ],
    [
      "a non-JSON response",
      failingFetch(new Response("<html>", { status: 200 })),
      "the response was not JSON",
    ],
    [
      "an unsuccessful response",
      failingFetch(json({ success: false, result: [] })),
      "the response was not a successful account list",
    ],
    [
      "an invalid account ID",
      failingFetch(json({ success: true, result: [{ id: "not-an-account" }] })),
      "the response contained an invalid account ID",
    ],
    [
      "a short page without pagination",
      failingFetch(json({ success: true, result: [{ id: developmentAccountId }] })),
      "the response omitted its pagination",
    ],
    [
      "a full page without pagination",
      failingFetch(json({ success: true, result: fullPage })),
      "the response omitted its pagination",
    ],
    [
      "pagination without total_count",
      failingFetch(
        json({
          success: true,
          result: [{ id: developmentAccountId }],
          result_info: { page: 1, per_page: 50, count: 1, total_pages: 1 },
        }),
      ),
      "the response omitted its pagination",
    ],
    [
      "invalid pagination",
      failingFetch(
        json({
          success: true,
          result: [{ id: developmentAccountId }],
          result_info: { count: 1, total_count: "1" },
        }),
      ),
      "the response had invalid pagination",
    ],
    [
      "an invalid total_pages",
      failingFetch(
        json(page([developmentAccountId], { total_count: 1, total_pages: "1" })),
      ),
      "the response had invalid pagination",
    ],
    [
      // The account listing's reported total names an account that no page
      // returned; Cloudflare repeats or empties later pages.
      "a short page whose total_count reports more accounts",
      failingFetch(() => json(page([developmentAccountId], { total_count: 2 }))),
      "a page added no accounts before the reported total",
    ],
    [
      "a later empty page before the reported total",
      pagedFetch([
        page([developmentAccountId], { total_count: 2 }),
        page([], { page: 2, total_count: 2 }),
      ]),
      "a page added no accounts before the reported total",
    ],
    [
      "total_pages that ends before total_count",
      failingFetch(
        json(page([developmentAccountId], { total_count: 2, total_pages: 1 })),
      ),
      "the response had inconsistent pagination",
    ],
    [
      "total_pages that continues past total_count",
      failingFetch(
        json(page([developmentAccountId], { total_count: 1, total_pages: 2 })),
      ),
      "the response had inconsistent pagination",
    ],
    [
      "a count that disagrees with the results",
      failingFetch(json(page([developmentAccountId], { count: 2, total_count: 2 }))),
      "the response had inconsistent pagination",
    ],
    [
      "more accounts than total_count",
      failingFetch(
        json(page([developmentAccountId, otherAccountId], { total_count: 1 })),
      ),
      "the response had inconsistent pagination",
    ],
    [
      "a total_count that changes between pages",
      pagedFetch([
        page([developmentAccountId], { total_count: 2 }),
        page([otherAccountId], { page: 2, total_count: 3 }),
      ]),
      "the response had inconsistent pagination",
    ],
    [
      "unbounded pagination",
      async (url) => {
        const number = Number(new URL(String(url)).searchParams.get("page"));
        const id = number.toString(16).padStart(32, "0");
        return json(page([id], { page: number, total_count: 1000 }));
      },
      "more than 20 pages of accounts",
    ],
  ]) {
    it(`fails the run on ${label}`, async () => {
      const message = await refusal(fetch);
      assert.match(message, listingRefusal);
      assert.ok(message.includes(`(${reason})`), message);
      assert.ok(
        message.includes(
          `the development account ${developmentAccountId} (CLOUDFLARE_ACCOUNT_ID)`,
        ),
        message,
      );
    });
  }
});

// The environment of each entrypoint holds only the Cloudflare variables, so
// a render, Wrangler, database parse or connection, or smoke request that ran
// before the preflight would fail with a different error, make a request the
// stub refuses, or count as an injected step.
describe("development entrypoints verify the Cloudflare token first", () => {
  const productionOnly =
    /^Error: DEV_CLOUDFLARE_TOKEN_SCOPE: .*can access the production account/u;
  const counted = () => {
    const counter = { count: 0 };
    counter.step = async () => {
      counter.count += 1;
    };
    return counter;
  };

  for (const [name, invoke] of [
    ["deploy:dev", () => deployDevelopment()],
    ["deploy:dev:topology", () => deployDevelopmentTopology({ onlyKinds: ["app"] })],
    [
      "db:migrate:dev",
      (step) =>
        migrateDevelopment({
          database: { url: "postgresql://dev:secret@dev.invalid/skillplane" },
          run: step,
        }),
    ],
    [
      "db:migrate:dev:topology",
      (step) => migrateDevelopmentTopology({ migrate: step }),
    ],
    [
      "db:prepare:dev:topology",
      () =>
        prepareDevelopmentTopologyDatabases({
          confirmControlDatabase: "skillplane_control",
          confirmRegionalizeDatabase: "skillplane",
        }),
    ],
    ["smoke:dev", () => smokeDevelopment()],
    ["test:dev:oauth", (step) => testDevelopmentOAuth({ verify: step })],
    [
      "r2:sync:dev",
      (step) =>
        reconcileDevelopmentBundles({ getSourceObject: step, putTargetObject: step }),
    ],
  ]) {
    it(`${name} refuses a production-account token before any other step`, async () => {
      const calls = [];
      const steps = counted();
      await withDevelopmentCloudflare(
        { fetch: accountListing([developmentAccountId, productionAccountId], calls) },
        () => assert.rejects(invoke(steps.step), productionOnly),
      );
      assert.equal(steps.count, 0);
      assert.deepEqual(
        calls.map((call) => call.authorization),
        [`Bearer ${developmentToken}`],
      );
    });
  }

  it("db:migrate:dev continues with a development-only token", async () => {
    const steps = counted();
    const result = await withDevelopmentCloudflare(
      { fetch: accountListing([developmentAccountId]) },
      () =>
        migrateDevelopment({
          database: {
            url: "postgresql://dev:secret@dev.invalid/skillplane",
            fingerprint: "development",
          },
          run: steps.step,
        }),
    );
    assert.equal(result.ok, true);
    assert.equal(steps.count, 2);
  });

  it("smoke:dev reaches the development app only after the preflight passes", async () => {
    const requested = [];
    const listing = accountListing([developmentAccountId]);
    await withDevelopmentCloudflare(
      {
        fetch: async (url, init) => {
          if (String(url).startsWith("https://api.cloudflare.com/")) {
            requested.push("accounts");
            return listing(url, init);
          }
          requested.push(new URL(String(url)).host);
          throw new Error("smoke request stopped by the test");
        },
      },
      () => assert.rejects(smokeDevelopment(), /smoke request stopped by the test/u),
    );
    assert.deepEqual(requested, ["accounts", "skillplane-app.21n.dev"]);
  });

  it("smoke:dev sends the listing and smoke requests through options.fetch", async () => {
    const requested = [];
    const listing = accountListing([developmentAccountId]);
    const refuseGlobal = async () => {
      throw new Error("the global fetch must not be used");
    };
    await withDevelopmentCloudflare({ fetch: refuseGlobal }, () =>
      assert.rejects(
        smokeDevelopment({
          fetch: async (url, init) => {
            if (String(url).startsWith("https://api.cloudflare.com/")) {
              requested.push("accounts");
              return listing(url, init);
            }
            requested.push(new URL(String(url)).host);
            throw new Error("smoke request stopped by the test");
          },
        }),
        /smoke request stopped by the test/u,
      ),
    );
    assert.deepEqual(requested, ["accounts", "skillplane-app.21n.dev"]);
  });
});

// `.invalid` hosts never resolve: a refusal message, rather than ENOTFOUND,
// proves the command stopped before opening a connection. The obviously fake
// credential is assembled at runtime so no committed literal looks like one.
const fakeDatabaseLogin = ["dev", ["test", "password"].join("-")].join(":");
const developmentDatabaseUrl = (host, database) =>
  `postgresql://${fakeDatabaseLogin}@${host}.dev.invalid:5432/${database}`;
const developmentDatabaseUrls = {
  SKILLPLANE_DEV_CONTROL_DATABASE_URL: developmentDatabaseUrl(
    "control",
    "skillplane_control",
  ),
  SKILLPLANE_DEV_DATABASE_URL: developmentDatabaseUrl("insouth", "skillplane"),
  SKILLPLANE_DEV_USEAST_DATABASE_URL: developmentDatabaseUrl("useast", "skillplane"),
  SKILLPLANE_DEV_EUWEST_DATABASE_URL: developmentDatabaseUrl("euwest", "skillplane"),
};

describe("development topology commands require the production identities", () => {
  const isolationUnconfigured =
    /^Error: PRODUCTION_ISOLATION_UNCONFIGURED: SKILLPLANE_PRODUCTION_DATABASE_IDENTITIES /u;

  for (const [name, invoke] of [
    ["deploy:dev:topology", () => deployDevelopmentTopology({ onlyKinds: ["app"] })],
    [
      "db:prepare:dev:topology",
      () =>
        prepareDevelopmentTopologyDatabases({
          confirmControlDatabase: "skillplane_control",
          confirmRegionalizeDatabase: "skillplane",
        }),
    ],
    ["test:dev:oauth", (step) => testDevelopmentOAuth({ verify: step })],
  ]) {
    for (const identities of [undefined, "", " , "]) {
      it(`${name} refuses before reading a database URL when the identities are ${JSON.stringify(identities)}`, async () => {
        let verified = 0;
        await withDevelopmentCloudflare(
          {
            fetch: accountListing([developmentAccountId]),
            environment: {
              ...developmentDatabaseUrls,
              // An unparseable URL proves the refusal comes before parsing.
              SKILLPLANE_DEV_CONTROL_DATABASE_URL: "not a url",
              SKILLPLANE_PRODUCTION_DATABASE_IDENTITIES: identities,
              PGHOST: undefined,
              PGPORT: undefined,
            },
          },
          () =>
            assert.rejects(
              invoke(async () => {
                verified += 1;
              }),
              isolationUnconfigured,
            ),
        );
        assert.equal(verified, 0);
      });
    }
  }

  it("test:dev:oauth reads the databases once the identities are configured", async () => {
    let received;
    await withDevelopmentCloudflare(
      {
        fetch: accountListing([developmentAccountId]),
        environment: {
          ...developmentDatabaseUrls,
          SKILLPLANE_PRODUCTION_DATABASE_IDENTITIES:
            "control.prod.invalid/skillplane_control insouth.prod.invalid/skillplane",
          PGHOST: undefined,
          PGPORT: undefined,
        },
      },
      () =>
        testDevelopmentOAuth({
          verify: async (options) => {
            received = options;
            return { ok: true };
          },
        }),
    );
    assert.equal(
      new URL(received.databaseUrl).host,
      new URL(developmentDatabaseUrls.SKILLPLANE_DEV_CONTROL_DATABASE_URL).host,
    );
  });
});

describe("r2:sync:dev writes only through the verified development environment", () => {
  it("ignores a caller-supplied target environment and account", async () => {
    const otherToken = ["other", "test", "token"].join("-");
    const listing = accountListing([developmentAccountId]);
    const inventoryRequests = [];
    const ensured = [];
    const result = await withDevelopmentCloudflare(
      {
        fetch: async (url, init = {}) => {
          const target = new URL(String(url));
          if (target.pathname.endsWith("/accounts")) return listing(url, init);
          inventoryRequests.push({
            path: target.pathname,
            authorization: init.headers?.Authorization,
          });
          return Response.json({ success: true, result: [], result_info: {} });
        },
      },
      () =>
        reconcileDevelopmentBundles({
          targetEnvironment: {
            CLOUDFLARE_API_TOKEN: otherToken,
            CLOUDFLARE_ACCOUNT_ID: otherAccountId,
          },
          targetAccountId: otherAccountId,
          references: [],
          inventory: new Map(),
          sourceEnvironment: {},
          ensureTargetBucket: async ({ env }) => {
            ensured.push({
              token: env.CLOUDFLARE_API_TOKEN,
              accountId: env.CLOUDFLARE_ACCOUNT_ID,
            });
          },
        }),
    );
    assert.equal(result.ok, true);
    assert.deepEqual(ensured, [
      { token: developmentToken, accountId: developmentAccountId },
    ]);
    assert.deepEqual(inventoryRequests, [
      {
        path: `/client/v4/accounts/${developmentAccountId}/r2/buckets/${developmentBucket}/objects`,
        authorization: `Bearer ${developmentToken}`,
      },
    ]);
  });
});
