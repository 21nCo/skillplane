import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { developmentBucket } from "./lib/development-deployment.mjs";
import {
  accountListing,
  developmentAccountId,
  developmentToken,
  otherAccountId,
  withDevelopmentCloudflare,
} from "./lib/cloudflare-accounts-fixture.mjs";
import { deployDevelopmentTopology } from "./deploy-development-topology.mjs";
import { prepareDevelopmentTopologyDatabases } from "./prepare-development-topology-databases.mjs";
import { reconcileDevelopmentBundles } from "./reconcile-development-bundles.mjs";
import { testDevelopmentOAuth } from "./test-development-oauth.mjs";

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

  it("puts a missing bundle with the verified development token and account", async () => {
    const bytes = Buffer.from("test bundle contents");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const key = `workspaces/test-workspace/skills/test-skill/bundles/sha256/${digest}.zip`;
    const object = {
      key,
      size: bytes.byteLength,
      etag: createHash("md5").update(bytes).digest("hex"), // R2 single-part ETag
    };
    const listing = accountListing([developmentAccountId]);
    const inventoryUrl =
      `https://api.cloudflare.com/client/v4/accounts/${developmentAccountId}` +
      `/r2/buckets/${developmentBucket}/objects`;

    const result = await withDevelopmentCloudflare(
      {
        fetch: async (url, init) => {
          if (String(url) === inventoryUrl) {
            return Response.json({ success: true, result: [object] });
          }
          return listing(url, init);
        },
      },
      () =>
        reconcileDevelopmentBundles({
          targetEnvironment: {
            CLOUDFLARE_API_TOKEN: "test-other-token",
            CLOUDFLARE_ACCOUNT_ID: otherAccountId,
          },
          targetAccountId: otherAccountId,
          references: [{ key, digest: `sha256:${digest}`, byteSize: bytes.byteLength }],
          inventory: new Map(),
          sourceEnvironment: {},
          ensureTargetBucket: async () => undefined,
          getSourceObject: async (_bucket, _key, path) => {
            await writeFile(path, bytes);
            return true;
          },
          putTargetObject: async (bucket, objectKey, body, environment, accountId) => {
            assert.equal(bucket, developmentBucket);
            assert.equal(objectKey, key);
            assert.deepEqual(body, bytes);
            assert.equal(environment.CLOUDFLARE_API_TOKEN, developmentToken);
            assert.equal(environment.CLOUDFLARE_ACCOUNT_ID, developmentAccountId);
            assert.equal(accountId, developmentAccountId);
            return object;
          },
        }),
    );

    assert.equal(result.copied, 1);
  });
});
