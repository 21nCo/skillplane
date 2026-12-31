import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, it } from "vitest";
import { resolveTestDatabaseUrl } from "../../src/index.js";
import * as comparison from "../../../../scripts/compare-topology-move.mjs";
import {
  assertRateLimitBackfill,
  readRateLimitWindows,
} from "../../../../scripts/lib/topology-intended-changes.mjs";

const fingerprint = (row) =>
  createHmac("sha256", "test-comparison-key").update(row).digest("hex");

describe("workspace journal checksums", () => {
  it.each(["text", "citext", "checksum_types.citext"])("matches the previous grouped statement for %s across portion boundaries", async (type) => {
    const client = new pg.Client({ connectionString: await resolveTestDatabaseUrl() });
    await client.connect();
    try {
      await client.query(`
        BEGIN;
        SET LOCAL search_path TO public;
        ${type === "citext" ? "CREATE EXTENSION citext;" : ""}
        ${type === "checksum_types.citext" ? "CREATE SCHEMA checksum_types; CREATE EXTENSION citext WITH SCHEMA checksum_types;" : ""}
        CREATE TABLE checksum_fixture (__ns ${type} NOT NULL, value text, position integer);
        INSERT INTO checksum_fixture VALUES
          ('one', '🙂', 1),
          ('portion', 'ä', 2), ('Portion', 'z', 1),
          ('extra', 'same', 1), ('extra', 'same', 1), ('extra', '日本語', 2),
          ('large', repeat('é', 300000), 1), ('large', E'a\\nb', 2)
      `);
      const { rows } = await client.query(`
        SELECT t.__ns AS workspace, count(*)::text || ':' ||
               md5(string_agg(to_jsonb(t)::text, '' ORDER BY to_jsonb(t)::text)) AS checksum
          FROM checksum_fixture t GROUP BY t.__ns
      `);
      const expected = new Map(rows.map(({ workspace, checksum }) => [workspace, checksum]));
      const read = (workspaces = [...expected.keys()]) =>
        comparison.checksumWorkspaceRows(client, "checksum_fixture", "__ns", workspaces, 2);
      assert.deepEqual(await read(), expected);
      if (type !== "text") {
        const { workspace, checksum } = rows.find(({ workspace }) => workspace.toLowerCase() === "portion");
        assert.match(checksum, /^2:/u);
        assert.deepEqual(await read(["PORTION"]), new Map([["PORTION", checksum]]));
        await assert.rejects(read([workspace, "PORTION"]), /workspace_migration_runs\.evidence,checks/u);
      }
      for (const mutation of [
        "UPDATE checksum_fixture SET value = 'change' WHERE __ns = 'extra' AND position = 2",
        "DELETE FROM checksum_fixture WHERE __ns = 'extra' AND position = 2",
        "INSERT INTO checksum_fixture VALUES ('extra', 'added', 2)",
      ]) {
        await client.query("SAVEPOINT original_rows");
        await client.query(mutation);
        assert.notEqual((await read()).get("extra"), expected.get("extra"));
        await client.query("ROLLBACK TO SAVEPOINT original_rows");
        await client.query("RELEASE SAVEPOINT original_rows");
      }
    } finally {
      await client.end();
    }
  });
});

describe("0059 cutover comparison", () => {
  let client;
  let windows;
  let rows;
  let start;
  let end;
  let expired;
  let during;
  let last;

  beforeAll(async () => {
    client = new pg.Client({ connectionString: await resolveTestDatabaseUrl() });
    await client.connect();
    await client.query(`
      CREATE TEMP TABLE api_rate_limits (
        bucket_hash text NOT NULL, window_started_at timestamptz NOT NULL,
        request_count integer NOT NULL, expires_at timestamptz NOT NULL
      );
      CREATE TEMP TABLE observed_sf_kv (
        key text, value text, expires_at bigint, cas_applied integer
      );
      INSERT INTO api_rate_limits
      SELECT name, expiry - interval '1 minute', 2, expiry
      FROM (VALUES
        ('test-expired', '2026-01-01 00:00:00+00'::timestamptz),
        ('test-during',  '2026-01-01 00:00:00.000001+00'),
        ('test-equal-a', '2026-01-01 00:01:00+00'),
        ('test-equal-b', '2026-01-01 00:01:00+00'),
        ('test-last',    '2026-01-01 00:02:00+00')
      ) AS fixture(name, expiry)
    `);
    const capture = await readRateLimitWindows(client, (row) => row);
    [expired, during, , , last] = capture.map((row) => row.fingerprint);
    rows = capture.slice(2).map((row) => row.fingerprint);
    windows = capture.map((row) => ({
      expiresUs: row.expiresUs,
      fingerprint: fingerprint(row.fingerprint),
    }));
    start = capture[0].expiresUs;
    end = capture[1].expiresUs;
  });

  afterAll(async () => {
    await client?.end();
  });

  const compare = async (actual) => {
    await client.query("TRUNCATE observed_sf_kv");
    await client.query(
      "INSERT INTO observed_sf_kv SELECT * FROM jsonb_populate_recordset(NULL::observed_sf_kv, $1)",
      [`[${actual.join(",")}]`],
    );
    const { rows } = await client.query(
      "SELECT to_jsonb(observed_sf_kv)::text AS row_json FROM observed_sf_kv",
    );
    assertRateLimitBackfill(windows, rows.map((row) => fingerprint(row.row_json)), start, end);
  };
  const rejects = (actual) => assert.rejects(() => compare(actual), /sf_kv/);

  it("rejects a gap before the unbroken end", () => rejects([during, last]));
  it("rejects a missing last window", () => rejects(rows.slice(0, -1)));
  it("rejects an extra row", () => rejects([...rows, last]));
  it("rejects an altered expiry in a copied window", () => {
    const changed = { ...JSON.parse(last), expires_at: 0 };
    return rejects([...rows.slice(0, -1), JSON.stringify(changed)]);
  });
  it("rejects copying only one of two equal expiries", () => rejects(rows.slice(1)));
  it("rejects copying a window expired at the transaction start", () =>
    rejects([expired, during, ...rows]));
  it("accepts a window expiring within the interval when copied", () =>
    assert.doesNotReject(() => compare([during, ...rows])));
  it("accepts a window expiring within the interval when omitted", () =>
    assert.doesNotReject(() => compare(rows)));
});
