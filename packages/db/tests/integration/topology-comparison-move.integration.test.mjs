import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, it, vi } from "vitest";
import { loadMigrations, resolveTestDatabaseUrl } from "../../src/index.js";
import { globalPublishedBundleKey } from "../../../control-plane/dist/publication.js";
import { dropTestDatabase } from "./drop-database.test.support.js";
import {
  captureTopologyBefore,
  compareTopologyAfter,
} from "../../../../scripts/compare-topology-move.mjs";
import { migrateTopologyDatabases } from "../../../../scripts/migrate-topology-databases.mjs";
import { readSnapshotColumns } from "../../../../scripts/lib/database-snapshot.mjs";
import {
  addedColumns,
  addedTableColumns,
  topologyMigrationAudit,
} from "../../../../scripts/lib/topology-intended-changes.mjs";

const sourceCommit = "a".repeat(40);
const key = Buffer.alloc(32, 1);
const regionIds = ["test-first", "test-second"];
const manifest = { cells: regionIds.map((regionId) => ({ regionId })) };
const bundle = Buffer.from("test bundle");
const digest = `sha256:${createHash("sha256").update(bundle).digest("hex")}`;
const objectKey = `workspaces/test-workspace/skills/test-skill/bundles/sha256/${digest.slice(7)}.zip`;
const publicHeadKey = globalPublishedBundleKey({
  workspaceId: "test-workspace", skillId: "test-skill", versionId: "test-head", digest,
});
const testHash = (number) => number.toString(16).padStart(64, "0");
const fingerprint = (value) => createHash("sha256").update(value).digest("hex");
let admin;
let baseUrl;
let migrations;
const databasesMade = [];
const pools = [];

beforeAll(async () => {
  baseUrl = await resolveTestDatabaseUrl();
  migrations = await loadMigrations();
  admin = new pg.Pool({ connectionString: baseUrl, max: 1 });
});

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
  try {
    for (const name of databasesMade) await dropTestDatabase(admin, name);
  } finally {
    await admin?.end();
  }
}, 60_000);

async function newDatabase() {
  const name = `ski372_compare_${randomUUID().replaceAll("-", "")}_test`;
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  databasesMade.push(name);
  await admin.query(`CREATE DATABASE "${name}"`);
  const database = { url: url.href, fingerprint: fingerprint(name) };
  const pool = new pg.Pool({ connectionString: url.href, max: 1 });
  pools.push(pool);
  return { database, pool };
}

async function applyMigrations(pool, after, through, afterMigration = () => Promise.resolve()) {
  if (after === "0000") {
    await pool.query(`CREATE TABLE skillplane_schema_migrations (
      id text PRIMARY KEY, sha256 text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(),
      execution_ms integer NOT NULL CHECK (execution_ms >= 0)
    )`);
  }
  const client = await pool.connect();
  try {
    await client.query(
      "SELECT set_config('skillplane.initial_workspace_region', 'legacy', false)",
    );
    for (const migration of migrations.filter(({ id }) => {
      const number = id.slice(0, 4);
      return number > after && number <= through;
    })) {
      await client.query("BEGIN");
      await client.query(migration.sql);
      await client.query(
        "INSERT INTO skillplane_schema_migrations (id, sha256, execution_ms) VALUES ($1, $2, 0)",
        [migration.id, migration.sha256],
      );
      await client.query("COMMIT");
      await afterMigration(client, migration.id);
    }
  } finally {
    client.release(true);
  }
}

it("checks each audited schema change against PostgreSQL's resulting tables and columns", async () => {
  const { pool } = await newDatabase();
  await applyMigrations(pool, "0000", "0019");
  const baseline = await readSnapshotColumns(pool);
  let previous = baseline;
  await applyMigrations(pool, "0019", "9999", async (client, id) => {
    const observed = await readSnapshotColumns(client);
    const changed = [
      ...new Set([...Object.keys(previous), ...Object.keys(observed)]),
    ].filter(
      (table) => JSON.stringify(previous[table]) !== JSON.stringify(observed[table]),
    );
    const declared = topologyMigrationAudit[id][1].split(" ");
    for (const table of changed)
      assert.ok(declared.includes(table), `${id} changed ${table}`);
    previous = observed;
  });
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(previous).filter(([table]) => !Object.hasOwn(baseline, table)),
    ),
    Object.fromEntries(
      Object.entries(addedTableColumns).map(([table, columns]) => [
        table,
        columns.split(" "),
      ]),
    ),
  );
  const observedColumns = Object.fromEntries(
    Object.entries(baseline)
      .map(([table, columns]) => [
        table,
        previous[table].filter((column) => !columns.includes(column)),
      ])
      .filter(([, columns]) => columns.length),
  );
  const expectedColumns = Object.fromEntries(
    Object.entries(addedColumns)
      .filter(([table]) => Object.hasOwn(baseline, table))
      .map(([table, columns]) => [table, Object.keys(columns).sort()]),
  );
  assert.deepEqual(observedColumns, {
    ...expectedColumns,
    public_stats_counters: ["total_skills"],
  });
}, 60_000);

async function seed(pool) {
  await pool.query(`
    INSERT INTO authfn_users (id, primary_email, created_at, updated_at) VALUES ('test-person', 'person@example.org', now(), now());
    INSERT INTO workspaces (id, workspace_id, slug, name)
      VALUES ('test-workspace', 'test-workspace', 'test-space', 'Test space');
    INSERT INTO skills (id, workspace_id, slug, name, visibility)
      VALUES ('test-skill', 'test-workspace', 'test-skill', 'Test skill', 'public');
    INSERT INTO skill_versions (id, workspace_id, skill_id, revision, semantic_version, status,
      source, content_digest, manifest, created_by_actor_type, created_by_actor_id,
      r2_object_key, bundle_byte_size, published_at, base_version_id, created_by_agent, created_by_model)
      VALUES
      ('test-base', 'test-workspace', 'test-skill', 1, '1.0.0', 'published',
        'human', '${digest}', '{}', 'user', 'test-person', '${objectKey}', ${bundle.length}, now(), NULL, NULL, NULL),
      ('test-head', 'test-workspace', 'test-skill', 2, '1.0.1', 'published',
        'human', '${digest}', '{}', 'user', 'test-person', '${objectKey}', ${bundle.length}, now(), 'test-base', NULL, NULL),
      ('test-candidate', 'test-workspace', 'test-skill', 3, NULL, 'pending_review',
        'agent_amendment', '${digest}', '{}', 'user', 'test-person', '${objectKey}', ${bundle.length}, NULL, 'test-base', 'test-agent', 'test-model');
    UPDATE skills SET current_published_version_id = 'test-head' WHERE id = 'test-skill';
    INSERT INTO amendment_reviews (id, workspace_id, skill_id, proposed_version_id,
      requested_by_actor_type, requested_by_actor_id)
      VALUES ('test-review', 'test-workspace', 'test-skill', 'test-candidate', 'user', 'test-person');

    INSERT INTO authfn_oauth_clients (client_id, client_name, source)
      VALUES ('test-client', 'Test client', 'dynamic');
    INSERT INTO authfn_oauth_consents (id, user_id, client_id, resource, scopes)
      VALUES ('test-consent', 'test-person', 'test-client', 'test-resource', '[]');
    INSERT INTO authfn_oauth_authorization_requests (id, request_hash, payload, expires_at)
      VALUES ('test-request', '${testHash(1)}', '{}', now() + interval '1 hour');
    INSERT INTO authfn_oauth_authorization_codes (id, code_hash, user_id, client_id, redirect_uri,
      resource, scopes, code_challenge, expires_at)
      VALUES ('test-code', '${testHash(2)}', 'test-person', 'test-client', 'http://localhost/test',
        'test-resource', '[]', repeat('x', 43), now() + interval '1 hour');
    INSERT INTO authfn_oauth_access_tokens (id, token_hash, family_id, user_id, client_id, resource, scopes, expires_at)
      VALUES ('test-access', '${testHash(3)}', 'test-family', 'test-person', 'test-client',
        'test-resource', '[]', now() + interval '1 hour');
    INSERT INTO authfn_oauth_refresh_tokens (id, token_hash, family_id, user_id, client_id, resource, scopes, expires_at)
      VALUES ('test-refresh', '${testHash(4)}', 'test-family', 'test-person', 'test-client',
        'test-resource', '[]', now() + interval '1 hour');
    INSERT INTO api_rate_limits VALUES ('test-window', now(), 2, now() + interval '1 hour');

    CREATE TABLE test_parent (id bigint GENERATED BY DEFAULT AS IDENTITY (START WITH 100 INCREMENT BY -2 MAXVALUE 1000000) PRIMARY KEY,
      __ns text NOT NULL, label text NOT NULL);
    CREATE TABLE test_child (id bigserial PRIMARY KEY, __ns text NOT NULL, parent_id bigint NOT NULL REFERENCES test_parent(id));
    INSERT INTO test_parent (__ns, label) VALUES ('test-workspace', 'first'), ('test-workspace', 'second');
    INSERT INTO test_child (__ns, parent_id) VALUES ('test-workspace', 100), ('test-workspace', 98);
  `);
}

function bucket() {
  const contents = new Map();
  return {
    async read(location) {
      const key = typeof location === "string" ? location : location.key;
      assert.ok(contents.has(key), `fixture object ${key} missing`);
      return contents.get(key);
    },
    async put(key, bytes) {
      contents.set(key, bytes);
    },
    async delete(key) {
      contents.delete(key);
    },
    async putIfAbsent({ key, bytes }) {
      if (contents.has(key)) return "exists";
      contents.set(key, bytes);
      return "created";
    },
  };
}

async function moveFrom(baseline, { historyRows = 0, interruptDelete = false } = {}) {
  const [control, first, second] = await Promise.all(
    regionIds.concat("legacy").map(newDatabase),
  );
  await applyMigrations(control.pool, "0000", "0019");
  await seed(control.pool);
  if (historyRows) {
    await control.pool.query(`
      INSERT INTO workspaces (id, workspace_id, slug, name)
      SELECT 'test-space-' || n, 'test-space-' || n, 'test-space-' || n, 'Test space'
        FROM generate_series(1, 4) n;
      CREATE TABLE test_history (id text PRIMARY KEY, __ns text NOT NULL, body text NOT NULL);
    `);
    await control.pool.query(`
      WITH numbered AS (
        SELECT n, n % 5 AS workspace FROM generate_series(1, $1::integer) n
      )
      INSERT INTO test_history
      SELECT n::text, CASE WHEN workspace = 0 THEN 'test-workspace'
                           ELSE 'test-space-' || workspace END,
             repeat(md5(n::text), CASE WHEN n = $1 / 2 THEN 8100 ELSE 20 END)
        FROM numbered
    `, [historyRows]);
  }
  if (baseline !== "0019") {
    await applyMigrations(control.pool, "0019", baseline);
    await control.pool.query(`
      INSERT INTO public_skill_version_lifecycle (version_id, workspace_id, deprecated_at, reason)
      VALUES ('test-base', 'test-workspace', now(), 'test-deprecation');
    `);
    await control.pool.query(`
      INSERT INTO public_skill_projections
        (workspace_id, workspace_slug, skill_id, skill_slug, version_id, semantic_version,
         digest, object_key, projection_sequence)
      VALUES ('test-workspace', 'test-space', 'test-skill', 'test-skill', 'test-head', '1.0.1', $1, $2, 7)
    `, [digest, publicHeadKey]);
    await control.pool.query(`
      CREATE SCHEMA test_backfill_clock;
      CREATE TABLE test_backfill_clock.observed (at timestamptz NOT NULL);
      CREATE FUNCTION test_backfill_clock.capture() RETURNS event_trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_event_trigger_ddl_commands()
                    WHERE objid = to_regclass('public.sf_kv') AND object_type = 'table') THEN
          INSERT INTO test_backfill_clock.observed VALUES (statement_timestamp());
        END IF;
      END;
      $$;
      CREATE EVENT TRIGGER test_backfill_clock ON ddl_command_end
        WHEN TAG IN ('CREATE TABLE') EXECUTE FUNCTION test_backfill_clock.capture();
    `);
  }
  const databases = {
    control: control.database,
    cells: { [regionIds[0]]: first.database, [regionIds[1]]: second.database },
  };
  const source = bucket();
  const regional = bucket();
  const publicObjects = bucket();
  await source.put(objectKey, bundle);
  const options = {
    databases,
    regionIds,
    sourceCommit,
    objects: { source, regional, public: publicObjects },
    beforeSha256: fingerprint("test-before"),
  };
  const before = await captureTopologyBefore(options, key);
  async function migrate() {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "0".repeat(32));
    try {
      return await migrateTopologyDatabases({
        databases,
        manifest,
        sourceRevision: { commit: sourceCommit },
        backupPassphrase: "test-password-".repeat(4),
        legacyBucketName: "test-old",
        publicBucketName: "test-public",
        cellBucketNames: { [regionIds[0]]: "test-first", [regionIds[1]]: "test-second" },
        sourceObjects: source,
        regionalObjects: regional,
        publicObjects,
        backupDatabase: async ({ database }) => ({
          ok: true,
          createdAt: new Date().toISOString(),
          databaseFingerprint: database.fingerprint,
          restoreListVerified: true,
          encryptedSha256: fingerprint("test-backup-fixture"),
        }),
        writeSafetyState: async () => ({}),
        tlsEvidence: () => ({}),
      });
    } finally {
      vi.unstubAllEnvs();
    }
  }
  let finishDelete;
  if (interruptDelete) {
    const remove = regional.delete;
    regional.delete = async (key) => {
      regional.delete = remove;
      finishDelete = () => remove(key);
      throw new Error("R2_OBJECT_DELETE_FAILED:TRANSPORT");
    };
    await assert.rejects(migrate(), /R2_OBJECT_DELETE_FAILED:TRANSPORT/u);
    await control.pool.query(`
      UPDATE workspace_placements
         SET migration = jsonb_set(migration, '{recoveryLeaseExpiresAt}', '0')
       WHERE migration IS NOT NULL
    `);
  }
  await migrate();
  const compare = () => compareTopologyAfter(options, key, before);
  assert.equal((await compare()).result, "pass");
  return { control: control.pool, first: first.pool, compare, regional, publicObjects, migrate, finishDelete };
}

it("preserves the restarted cutover's bundle after a delayed rollback DELETE", async () => {
  const moved = await moveFrom("0019", { interruptDelete: true });
  await moved.finishDelete();
  assert.equal((await moved.compare()).result, "pass");
  assert.equal((await moved.migrate()).alreadyComplete, true);
  assert.equal((await moved.compare()).result, "pass");
}, 90_000);

it("bounds database requests for the five-workspace move and comparison", async () => {
  const fullSize = process.env.SKILLPLANE_MIGRATION_FULL_SIZE === "1";
  const historyRows = fullSize ? 338_786 : 1_600;
  const query = pg.Client.prototype.query;
  let requests = 0;
  pg.Client.prototype.query = function (...args) {
    requests++;
    return query.apply(this, args);
  };
  try {
    const moved = await moveFrom("0019", { historyRows });
    const result = await moved.first.query("SELECT count(*)::integer AS count FROM test_history");
    assert.equal(result.rows[0].count, historyRows);
    if (fullSize) console.info("Five-workspace SQL requests", requests);
    // Both counts include fixture setup (9,748 requests on the small PG17 fixture).
    assert.ok(requests < (fullSize ? 12_500 : 9_800), `${requests} SQL requests`);
  } finally {
    pg.Client.prototype.query = query;
  }
}, 180_000);

describe("a complete 0050 move", () => {
  let moved;
  beforeAll(async () => {
    moved = await moveFrom("0050");
  }, 60_000);

  it("checks the published bundle even when the projection keeps its positive sequence", async () => {
    const { rows: [projection] } = await moved.control.query(`
      SELECT projection_sequence::text AS seq FROM public_skill_projections WHERE version_id = 'test-head'
    `);
    assert.equal(projection.seq, "7");
    try {
      await moved.publicObjects.delete(publicHeadKey);
      await assert.rejects(moved.compare(), /public_skill_projections\.object_key/u);
    } finally {
      await moved.publicObjects.put(publicHeadKey, bundle);
    }
  });

  it("records the exact 0059 statement timestamp in the migration ledger", async () => {
    const { rows } = await moved.control.query(`
      SELECT applied_at = observed.at AS same_instant
        FROM skillplane_schema_migrations CROSS JOIN test_backfill_clock.observed
       WHERE id = '0059_control_atomic_kv.sql'
    `);
    assert.deepEqual(rows, [{ same_instant: true }]);
  });
});

describe("a complete 0019 move", () => {
  let moved;
  beforeAll(async () => {
    moved = await moveFrom("0019");
  }, 60_000);

  it("compares the baseline and independently reserved sequence keys", async () => {
    const { rows } = await moved.first.query(
      "SELECT id::text, label FROM test_parent ORDER BY label",
    );
    assert.equal(rows.length, 2);
    assert.ok(rows.every(({ id }) => BigInt(id) < 98n));
  });

  it("rejects a sequence that would reuse a moved key", async () => {
    const client = await moved.first.connect();
    try {
      const {
        rows: [{ last_value: restart }],
      } = await client.query("SELECT last_value FROM test_parent_id_seq");
      try {
        await client.query("ALTER SEQUENCE test_parent_id_seq RESTART WITH 100");
        await assert.rejects(
          moved.compare(),
          /TOPOLOGY_COMPARISON_DIFFERENCE:test_parent\.id,sequence/u,
        );
      } finally {
        await client.query(
          `ALTER SEQUENCE test_parent_id_seq RESTART WITH ${BigInt(restart)}`,
        );
      }
    } finally {
      client.release(true);
    }
  });

  const changed = [
    [
      "first",
      "skill_versions",
      "id = 'test-candidate'",
      "change_summary = 'lost text'",
      { id: "test-extra", revision: 99 },
    ],
    [
      "first",
      "amendment_reviews",
      "id = 'test-review'",
      "decision_reason = 'changed reason'",
      { id: "test-extra", proposed_version_id: "test-extra" },
    ],
    [
      "control",
      "authfn_oauth_consents",
      "id = 'test-consent'",
      "revoked_at = NULL",
      { id: "test-extra", resource: "test-other" },
    ],
    [
      "control",
      "authfn_oauth_access_tokens",
      "id = 'test-access'",
      "revoked_at = NULL",
      { id: "test-extra", token_hash: testHash(19) },
    ],
    [
      "control",
      "authfn_oauth_refresh_tokens",
      "id = 'test-refresh'",
      "revoked_at = NULL",
      { id: "test-extra", token_hash: testHash(19) },
    ],
    [
      "control",
      "authfn_oauth_authorization_requests",
      "id = 'test-request'",
      "consumed_at = NULL",
      { id: "test-extra", request_hash: testHash(19) },
    ],
    [
      "control",
      "authfn_oauth_authorization_codes",
      "id = 'test-code'",
      "consumed_at = NULL",
      { id: "test-extra", code_hash: testHash(19) },
    ],
    [
      "control",
      "public_stats_counters",
      "id = 'test-workspace'",
      "total_skills = 100",
      { id: "test-extra" },
    ],
    [
      "control",
      "skillplane_schema_migrations",
      "id LIKE '0066_%'",
      `sha256 = '${testHash(19)}'`,
      { id: "9999_test.sql" },
    ],
  ];

  describe.each(changed)("%s %s", (location, table, where, update, extra) => {
    it.each(["extra", "missing", "changed"])("reports a %s row", async (operation) => {
      const client = await moved[location].connect();
      try {
        // Test corruption without firing normal application-side repairs.
        await client.query("SET session_replication_role = replica");
        await client.query(
          `CREATE TEMP TABLE saved_row AS SELECT * FROM "${table}" WHERE ${where}`,
        );
        const { rowCount } = await client.query("SELECT * FROM saved_row");
        assert.equal(rowCount, 1);
        if (operation === "extra") {
          await client.query(
            `
            INSERT INTO "${table}" SELECT (jsonb_populate_record(
              NULL::"${table}", to_jsonb(saved_row) || $1::jsonb)).* FROM saved_row
          `,
            [extra],
          );
        } else {
          await client.query(
            operation === "missing"
              ? `DELETE FROM "${table}" WHERE ${where}`
              : `UPDATE "${table}" SET ${update} WHERE ${where}`,
          );
        }
        await assert.rejects(
          moved.compare(),
          new RegExp(`TOPOLOGY_COMPARISON_DIFFERENCE:${table}\\.`, "u"),
        );
      } finally {
        try {
          await client.query(`DELETE FROM "${table}" WHERE ${where} OR id = 'test-extra' OR id = '9999_test.sql';
            INSERT INTO "${table}" SELECT * FROM saved_row;
            DROP TABLE saved_row;
            RESET session_replication_role;`);
        } finally {
          client.release(true);
        }
      }
    });
  });

  it.each([
    [
      "unlisted_table",
      "CREATE TABLE unlisted_table (id integer)",
      "DROP TABLE unlisted_table",
    ],
    [
      "skills",
      "ALTER TABLE skills ADD COLUMN unlisted_column text",
      "ALTER TABLE skills DROP COLUMN unlisted_column",
    ],
    [
      "test_child",
      "UPDATE test_child SET parent_id = CASE parent_id WHEN -1 THEN -2 ELSE (SELECT min(id) FROM test_parent) END",
      "UPDATE test_child c SET parent_id = p.id FROM test_parent p WHERE p.label = CASE WHEN c.id = (SELECT min(id) FROM test_child) THEN 'first' ELSE 'second' END",
    ],
  ])("reports a change to %s", async (table, mutation, undo) => {
    const client = await moved.first.connect();
    try {
      await client.query("SET session_replication_role = replica");
      await client.query(mutation);
      await assert.rejects(
        moved.compare(),
        new RegExp(`TOPOLOGY_COMPARISON_DIFFERENCE:${table}\\.`, "u"),
      );
    } finally {
      await client.query(undo);
      client.release(true);
    }
  });

  it("rejects an extra or falsified journal check and accepts the restored journal", async () => {
    const client = await moved.control.connect();
    try {
      await client.query(
        "CREATE TEMP TABLE saved_run AS SELECT id, evidence FROM workspace_migration_runs WHERE phase = 'complete'",
      );
      for (const changed of [
        "evidence #- '{checks,0}'",
        "jsonb_set(jsonb_set(evidence, '{checks,0,source}', to_jsonb('0:d41d8cd98f00b204e9800998ecf8427e'::text)), '{checks,0,target}', to_jsonb('0:d41d8cd98f00b204e9800998ecf8427e'::text))",
      ]) {
        await client.query(
          `UPDATE workspace_migration_runs SET evidence = ${changed} WHERE phase = 'complete'`,
        );
        await assert.rejects(moved.compare(), /workspace_migration_runs/u);
        await client.query(
          "UPDATE workspace_migration_runs r SET evidence = s.evidence FROM saved_run s WHERE r.id = s.id",
        );
      }
      assert.equal((await moved.compare()).result, "pass");
    } finally {
      client.release(true);
    }
  });

  it("accepts a journal entry computed by the previous checksum statement", async () => {
    const { rows: [{ value }] } = await moved.first.query(`
      SELECT count(*)::text || ':' ||
             md5(string_agg(to_jsonb(t)::text, '' ORDER BY to_jsonb(t)::text)) AS value
        FROM test_parent t WHERE __ns = 'test-workspace'
    `);
    const client = await moved.control.connect();
    try {
      const { rows: [run] } = await client.query(
        "SELECT id, evidence FROM workspace_migration_runs WHERE phase = 'complete'",
      );
      const original = JSON.stringify(run.evidence);
      const check = run.evidence.checks.find(({ name }) => name === "database:v2:test_parent");
      assert.equal(check.target, value);
      check.source = value;
      check.target = value;
      await client.query("UPDATE workspace_migration_runs SET evidence = $1 WHERE id = $2",
        [JSON.stringify(run.evidence), run.id]);
      try {
        const result = await moved.compare();
        assert.equal(result.result, "pass");
        assert.equal(result.differences, 0);
      } finally {
        await client.query("UPDATE workspace_migration_runs SET evidence = $1 WHERE id = $2",
          [original, run.id]);
      }
    } finally {
      client.release();
    }
  });

  it("compares evidence from a different clock without dropping its time order check", async () => {
    const client = await moved.control.connect();
    try {
      await client.query("CREATE TEMP TABLE saved_clock AS SELECT id, evidence FROM workspace_migration_runs WHERE phase = 'complete'");
      await client.query(`UPDATE workspace_migration_runs
        SET evidence = evidence || '{"startedAt":"2025-01-01T00:00:00Z","completedAt":"2025-01-01T00:00:01Z"}'::jsonb
        WHERE phase = 'complete'`);
      assert.equal((await moved.compare()).result, "pass");
      await client.query(`UPDATE workspace_migration_runs
        SET evidence = jsonb_set(evidence, '{completedAt}', '"2024-01-01T00:00:00Z"'::jsonb)
        WHERE phase = 'complete'`);
      await assert.rejects(moved.compare(), /workspace_migration_runs/u);
    } finally {
      await client.query("UPDATE workspace_migration_runs r SET evidence = s.evidence FROM saved_clock s WHERE r.id = s.id");
      client.release(true);
    }
  });

  it("reports changed bytes in a verified bundle", async () => {
    try {
      await moved.regional.put(objectKey, Buffer.from("wrong bytes"));
      await assert.rejects(
        moved.compare(),
        /TOPOLOGY_COMPARISON_DIFFERENCE:skill_versions\.r2_object_key/u,
      );
    } finally {
      await moved.regional.put(objectKey, bundle);
    }
  });

  it("reports a missing public copy of a published bundle", async () => {
    const {
      rows: [{ object_key: objectKey }],
    } = await moved.control.query(
      "SELECT object_key FROM public_skill_projections WHERE version_id = 'test-head'",
    );
    try {
      await moved.publicObjects.delete(objectKey);
      await assert.rejects(
        moved.compare(),
        /TOPOLOGY_COMPARISON_DIFFERENCE:public_skill_projections\.object_key/u,
      );
    } finally {
      await moved.publicObjects.put(objectKey, bundle);
    }
  });

  it("rejects a disabled verification guard", async () => {
    const sql = "ALTER TABLE skill_verification_claim_results";
    try {
      await moved.first.query(`${sql} DISABLE TRIGGER skill_verification_results_protect`);
      await assert.rejects(moved.compare(), /skill_verification_results_protect/u);
    } finally {
      await moved.first.query(`${sql} ENABLE TRIGGER skill_verification_results_protect`);
    }
  });

  it("rejects a verification guard replaced with an always-false condition", async () => {
    const trigger = "skill_verification_results_protect";
    const table = "skill_verification_claim_results";
    const definition = `CREATE OR REPLACE TRIGGER ${trigger}
      BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW`;
    const handler = "EXECUTE FUNCTION skillplane_protect_verification_result()";
    try {
      await moved.first.query(`${definition} WHEN (false) ${handler}`);
      await assert.rejects(moved.compare(), /skill_verification_results_protect/u);
    } finally {
      await moved.first.query(`${definition} ${handler}`);
    }
  });
});
