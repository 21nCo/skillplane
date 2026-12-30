import { PostgresWorkspaceMigrationOperations } from "@skillplane/control-plane";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase, resolveTestDatabaseUrl } from "../../src/index.js";

// PostgreSQL's limit for all elements of one jsonb array.
const jsonbArrayLimit = 268_435_455;
// The full size takes minutes, so CI proves the same with a small limit:
//   SKILLPLANE_MIGRATION_FULL_SIZE=1 vitest run tests/integration/migration-portions
const fullSize = process.env.SKILLPLANE_MIGRATION_FULL_SIZE === "1";

describe("workspace migration portions", () => {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  const names = [`portions_source_${suffix}_test`, `portions_target_${suffix}_test`];
  const parent = "portions_parent";
  const child = "portions_child";
  const plain = "portions_plain";
  let admin: Pool;
  let source: Pool;
  let target: Pool;
  const objects = {
    read: async () => new Uint8Array(),
    put: async () => undefined,
    delete: async () => undefined,
  };

  beforeAll(async () => {
    const url = new URL(await resolveTestDatabaseUrl());
    url.pathname = "/postgres";
    admin = new Pool({ connectionString: url.toString() });
    const pools: Pool[] = [];
    for (const name of names) {
      await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
      url.pathname = `/${name}`;
      await migrateDatabase(url.toString());
      pools.push(new Pool({ connectionString: url.toString(), max: 5 }));
    }
    [source, target] = pools as [Pool, Pool];
    await source.query(
      `CREATE TABLE ${parent} (
         id bigserial PRIMARY KEY, __ns text NOT NULL, value text NOT NULL
       );
       CREATE TABLE ${child} (
         id bigserial PRIMARY KEY, __ns text NOT NULL,
         parent_id bigint NOT NULL REFERENCES ${parent}(id)
       );
       CREATE TABLE ${plain} (
         id text PRIMARY KEY, __ns text NOT NULL, value text NOT NULL
       )`,
    );
  }, 90_000);

  afterAll(async () => {
    await Promise.all([source?.end(), target?.end()]);
    for (const name of names) {
      await admin?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
    await admin?.end();
  }, 90_000);

  /** Moves one workspace and records every request and its largest parameter. */
  async function move(workspace: string, limit?: { rows: number; bytes: number }) {
    const requests: { sql: string; bytes: number; rows: number }[] = [];
    const observe = (pool: Pool) => {
      const run =
        (query: Pool["query"]) =>
        async <Row extends Record<string, unknown>>(
          sql: string,
          values?: readonly unknown[],
        ) => {
          const portion = values?.find(
            (value): value is string =>
              typeof value === "string" && value.startsWith("[{"),
          );
          requests.push({
            sql,
            bytes: portion ? Buffer.byteLength(portion) : 0,
            // Counting the rows of a full-size portion would only cost memory.
            rows: portion && !fullSize ? (JSON.parse(portion) as unknown[]).length : 0,
          });
          return query<Row>(sql, values ? [...values] : undefined);
        };
      return {
        query: run(pool.query.bind(pool) as Pool["query"]),
        async connect() {
          const client = await pool.connect();
          return {
            query: run(client.query.bind(client) as unknown as Pool["query"]),
            release: () => client.release(),
          };
        },
      };
    };
    const control = observe(source);
    const operations = new PostgresWorkspaceMigrationOperations(
      control,
      observe(target),
      control,
      objects,
      objects,
      limit,
    );
    const context = {
      namespace: workspace,
      sourceRegionId: "legacy",
      targetRegionId: "in-south",
      sourceEpoch: 1,
      movingEpoch: 2,
    } as Parameters<PostgresWorkspaceMigrationOperations["quiesceSource"]>[0];
    await operations.quiesceSource(context);
    try {
      await operations.drainOutboxes(context);
      await operations.copyDatabase(context);
      const checks = await operations.verifyDatabase(context);
      expect(checks.filter((check) => !check.matched)).toEqual([]);
      await operations.rebuildGlobalResourceDirectory(context);
      await operations.resumeTarget(context);
      return { requests, checks };
    } catch (error) {
      await operations.rollbackSource({ ...context, cause: error });
      throw error;
    }
  }

  async function workspace(name: string): Promise<string> {
    const id = `workspace:portions-${name}`;
    await source.query(
      "INSERT INTO workspaces (id, workspace_id, slug, name) VALUES ($1, $1, $2, $2)",
      [id, `portions-${name}`],
    );
    return id;
  }

  async function addSkills(id: string, count: number): Promise<void> {
    await source.query(
      `INSERT INTO skills (id, workspace_id, slug, name, description, tags)
       SELECT $1 || ':skill-' || n, $1, 'skill-' || n, 'Skill ' || n, '', '{}'
         FROM generate_series(1, $2::integer) n`,
      [id, count],
    );
  }

  it(
    "moves a table whose rows do not fit into one jsonb array",
    async () => {
      const id = await workspace("large");
      const rows = fullSize ? 280 : 28;
      const rowBytes = fullSize ? 1_000_000 : 1_000;
      await source.query(
        `INSERT INTO ${parent} (__ns, value)
         SELECT $1, repeat('x', $3::integer) FROM generate_series(1, $2::integer)`,
        [id, rows, rowBytes],
      );
      await source.query(
        `INSERT INTO ${child} (__ns, parent_id) SELECT __ns, id FROM ${parent} WHERE __ns = $1`,
        [id],
      );
      const limit = fullSize ? undefined : { rows: 2_000, bytes: 10_000 };
      const total = rows * rowBytes;
      expect(total).toBeGreaterThan(fullSize ? jsonbArrayLimit : 10_000);

      const { requests } = await move(id, limit);

      const largest = Math.max(...requests.map((request) => request.bytes));
      expect(largest).toBeGreaterThan(0);
      // The rows themselves fit the limit; the separators come on top.
      expect(largest).toBeLessThanOrEqual((limit?.bytes ?? 8 * 1024 * 1024) + 2_001);
      const links = await target.query(
        `SELECT count(*)::integer AS count, count(DISTINCT parent.id)::integer AS parents
           FROM ${child} child
           JOIN ${parent} parent ON parent.id = child.parent_id AND parent.__ns = child.__ns
          WHERE child.__ns = $1`,
        [id],
      );
      expect(links.rows).toEqual([{ count: rows, parents: rows }]);
    },
    fullSize ? 900_000 : 30_000,
  );

  it("sends requests per portion and not per row", async () => {
    const limit = { rows: 100, bytes: 8 * 1024 * 1024 };
    const counts: number[] = [];
    for (const rows of [1, 100, 301]) {
      const id = await workspace(`requests-${rows.toString()}`);
      await addSkills(id, rows);
      const { requests } = await move(id, limit);
      counts.push(requests.length);
      expect(Math.max(...requests.map((request) => request.rows))).toBeLessThanOrEqual(
        100,
      );
    }
    const [one, full, more] = counts as [number, number, number];
    expect(full).toBe(one);
    // 301 rows are three more portions, each sent once for the checksum, once for
    // the insert and once for the directory of resources.
    expect(more).toBe(full + 9);
  }, 60_000);

  it("keeps the checksum of the whole table for every size of table", async () => {
    const limit = { rows: 5, bytes: 100_000 };
    for (const [name, values] of Object.entries({
      none: [],
      one: ["a"],
      portion: ["a", "b", "c", "d", "e"],
      "portion-and-one": ["a", "b", "c", "d", "e", "f"],
      text: [
        "Zürich",
        "日本語",
        "🙂",
        "a\u0301",
        "é",
        'quote " and \\ back',
        "line\nend",
      ],
      "large-rows": ["ä".repeat(300_000), "small", "z".repeat(200_000), "🙂"],
    })) {
      const id = await workspace(`checksum-${name}`);
      for (const [index, value] of values.entries()) {
        await source.query(`INSERT INTO ${plain} VALUES ($1, $2, $3)`, [
          `${id}:${index.toString()}`,
          id,
          value,
        ]);
      }
      // The checksum as it was computed from one array of all rows.
      const whole = await source.query<{ value: string }>(
        `SELECT count(*)::text || ':' ||
                md5(COALESCE(string_agg(value::text, '' ORDER BY value::text), '')) AS value
           FROM jsonb_array_elements(COALESCE(
                  (SELECT jsonb_agg(to_jsonb(${plain})) FROM ${plain} WHERE __ns = $1),
                  '[]'))`,
        [id],
      );
      const { checks } = await move(id, limit);
      const check = checks.find(({ name }) => name === `database:v2:${plain}`);
      expect(check?.source).toBe(whole.rows[0]?.value);
      expect(check?.target).toBe(whole.rows[0]?.value);
    }
  }, 60_000);

  it("keeps the order of the rows and the generated keys", async () => {
    const id = await workspace("order");
    await source.query(
      `INSERT INTO ${parent} (__ns, value)
       SELECT $1, 'row ' || lpad(n::text, 2, '0') FROM generate_series(1, 23) n`,
      [id],
    );
    const before = await source.query<{ value: string }>(
      `SELECT value FROM ${parent} WHERE __ns = $1 ORDER BY to_jsonb(${parent})::text`,
      [id],
    );
    await move(id, { rows: 5, bytes: 100_000 });
    const after = await target.query<{ id: string; value: string }>(
      `SELECT id::text, value FROM ${parent} WHERE __ns = $1 ORDER BY id`,
      [id],
    );
    expect(after.rows.map((row) => row.value)).toEqual(
      before.rows.map((row) => row.value),
    );
    const first = BigInt(after.rows[0]?.id ?? "0");
    expect(after.rows.map((row) => BigInt(row.id) - first)).toEqual(
      after.rows.map((_, index) => BigInt(index)),
    );
  }, 30_000);
});
