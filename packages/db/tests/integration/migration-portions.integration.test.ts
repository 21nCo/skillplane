import { PostgresWorkspaceMigrationOperations } from "@skillplane/control-plane";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readRowImagePortions } from "../../../control-plane/dist/postgres-row-checksum.js";
import { migrateDatabase, resolveTestDatabaseUrl } from "../../src/index.js";
import { dropTestDatabase } from "./drop-database.test.support.js";

// PostgreSQL's limit for all elements of one jsonb array.
const jsonbArrayLimit = 268_435_455;
// The full size takes minutes, so CI proves the same with a small limit:
//   SKILLPLANE_MIGRATION_FULL_SIZE=1 vitest run tests/integration/migration-portions
const fullSize = process.env.SKILLPLANE_MIGRATION_FULL_SIZE === "1";
const fullChecksum = process.env.SKILLPLANE_CHECKSUM_FULL_SIZE === "1";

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
         id text NOT NULL, __ns text NOT NULL, value text NOT NULL
       )`,
    );
  }, 90_000);

  afterAll(async () => {
    await Promise.all([source?.end(), target?.end()]);
    if (!admin) return;
    try {
      for (const name of names) await dropTestDatabase(admin, name);
    } finally {
      await admin.end();
    }
  }, 90_000);

  /** Moves one workspace and records every request and its largest parameter. */
  async function move(
    workspace: string,
    limit?: { rows: number; bytes: number },
    onRequest?: (sql: string) => Promise<void>,
  ) {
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
            rows: portion && (limit !== undefined || (!fullSize && !fullChecksum))
              ? (JSON.parse(portion) as unknown[]).length : 0,
          });
          await onRequest?.(sql);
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
      counts.push(requests.filter(({ bytes, sql }) =>
        bytes > 0 || sql.includes("INSERT INTO resource_routing_directory"),
      ).length);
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

  it("fills byte-limited pages again after encountering an oversized row", async () => {
    const client = await source.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const values = ['"aaa"', '"bbb"', '"ccccccccccc"', '"d"', '"e"', '"fff"', '"ggg"'];
      const pages: string[][] = [];
      for await (const { json } of readRowImagePortions<{ json: string }>(
        client,
        "SELECT unnest($1::text[]) AS value",
        [values],
        { rows: 100, bytes: 10 },
        "json",
      )) {
        pages.push(JSON.parse(json));
      }
      expect(pages.flat()).toEqual(values.map((value) => JSON.parse(value)));
      expect(pages[0]).toEqual(["aaa", "bbb"]);
      expect(pages.find((page) => page.includes("ccccccccccc"))).toEqual(["ccccccccccc"]);
      expect(pages.slice(2).some((page) => page.length > 1)).toBe(true);
      for (const page of pages.filter((page) => page.length > 1)) {
        expect(page.reduce((bytes, value) => bytes + Buffer.byteLength(JSON.stringify(value)), 0))
          .toBeLessThanOrEqual(10);
      }
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("keeps the checksum of the whole table for every size of table", async () => {
    const limit = { rows: 5, bytes: 100_000 };
    for (const [name, values] of Object.entries({
      none: [],
      one: ["a"],
      portion: ["a", "b", "c", "d", "e"],
      "portion-and-one": ["a", "b", "c", "d", "e", "f"],
      duplicates: ["same", "same"],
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
      for (const value of values) {
        await source.query(`INSERT INTO ${plain} VALUES ($1, $2, $3)`, [
          id,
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

  it("verifies the copied row images from one snapshot while rows change", async () => {
    const id = await workspace("concurrent-checksum");
    await source.query(
      `INSERT INTO ${plain} SELECT n::text, $1, repeat('before', 20) FROM generate_series(1, 6) n`,
      [id],
    );
    let readsOfPlain = 0;
    let changed = false;
    const { checks } = await move(id, { rows: 2, bytes: 300 }, async (sql) => {
      if (/DECLARE .*CURSOR/iu.test(sql) && sql.includes(`FROM "${plain}"`)) {
        readsOfPlain++;
      } else if (readsOfPlain === 3 && !changed && /FETCH FORWARD 1 /iu.test(sql)) {
        // Wait for the first portion; the write commits before the next fetch.
        readsOfPlain++;
      } else if (readsOfPlain === 4 && !changed && /FETCH FORWARD 1 /iu.test(sql)) {
        const writer = await target.connect();
        try {
          await writer.query("BEGIN; SET LOCAL session_replication_role = replica");
          await writer.query(`UPDATE ${plain} SET value = 'after' WHERE id = '6' AND __ns = $1`, [id]);
          await writer.query("COMMIT");
        } finally {
          writer.release(true);
        }
        changed = true;
      }
    });
    expect(changed).toBe(true);
    expect(checks.find(({ name }) => name === `database:v2:${plain}`)?.matched).toBe(true);
  }, 30_000);

  it.skipIf(!fullChecksum)("checks more than one GiB of row text without concatenating it", async () => {
    const id = await workspace("full-checksum");
    await source.query(
      `INSERT INTO ${plain}
       SELECT n::text, $1, repeat('x', 524288) FROM generate_series(1, 2060) n`,
      [id],
    );
    const { rows: totals } = await source.query<{ bytes: string }>(
      `SELECT sum(octet_length(to_jsonb(t)::text))::text AS bytes
         FROM ${plain} t WHERE __ns = $1`,
      [id],
    );
    expect(BigInt(totals[0]?.bytes ?? "0")).toBeGreaterThan(1n << 30n);
    console.info("Generated row text bytes:", totals[0]?.bytes);
    const started = performance.now();
    const { checks } = await move(id);
    const check = checks.find(({ name }) => name === `database:v2:${plain}`);
    console.info("Move and row checksum verification seconds:", (performance.now() - started) / 1000);
    expect(check?.target).toMatch(/^2060:[a-f0-9]{32}$/u);
    // @ts-expect-error The JavaScript comparison script has no declarations.
    const { checksumWorkspaceRows } = await import("../../../../scripts/compare-topology-move.mjs");
    const client = await target.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const comparisonStarted = performance.now();
      const observed = await checksumWorkspaceRows(client, plain, "__ns", [id]);
      console.info("Independent journal checksum seconds:", (performance.now() - comparisonStarted) / 1000);
      expect(observed.get(id)).toBe(check?.target);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    await expect(source.query(
      `SELECT md5(string_agg(to_jsonb(t)::text, '' ORDER BY to_jsonb(t)::text))
         FROM ${plain} t WHERE __ns = $1`,
      [id],
    )).rejects.toMatchObject({ code: "54000" });
  }, 900_000);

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
      `SELECT id::text, value FROM ${parent} WHERE __ns = $1 ORDER BY ${parent}.id`,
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
