import type { DatafnNamespaceMigrationContext } from "@datafn/server";
import type { MigrationCheck, WorkspaceMigrationOperations } from "./migration.js";
import {
  checksumOrderedRows,
  checksumPortionRows,
  readRowImagePortions,
} from "./postgres-row-checksum.js";

interface SqlResult<Row extends Record<string, unknown> = Record<string, unknown>> {
  readonly rows: readonly Row[];
  readonly rowCount?: number | null;
}

export interface MigrationSqlClient {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlResult<Row>>;
  release(): void;
}

export interface MigrationSqlPool {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlResult<Row>>;
  connect(): Promise<MigrationSqlClient>;
}

type MigrationSqlQueryable = Pick<MigrationSqlPool, "query">;

export interface WorkspaceMigrationObjectStore {
  read(key: string): Promise<Uint8Array>;
  put(key: string, bytes: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
}

// A failed batch settles before rollback can start deleting its objects.
async function mapBundleBatches<T>(
  keys: readonly string[],
  operation: (key: string) => Promise<T>,
): Promise<T[]> {
  const values: T[] = [];
  const bundleConcurrency = 4;
  for (let offset = 0; offset < keys.length; offset += bundleConcurrency) {
    const results = await Promise.allSettled(
      keys.slice(offset, offset + bundleConcurrency).map(async (key) => operation(key)),
    );
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      values.push(result.value);
    }
  }
  return values;
}

const regionalTables = [
  "skills",
  "skill_groups",
  "skill_group_skills",
  "skill_group_members",
  "skill_versions",
  "skill_sources",
  "skill_source_runs",
  "skill_source_bindings",
  "skill_version_git_provenance",
  "skill_version_files",
  "skill_version_compositions",
  "skill_version_dependencies",
  "skill_version_lifecycle",
  "skill_verification_runs",
  "skill_verification_claim_results",
  "skill_contexts",
  "context_knowledge_revisions",
  "context_notes",
  "context_note_revisions",
  "amendment_reviews",
  "audit_events",
  "analytics_daily",
  "analytics_daily_summary",
  "analytics_daily_dimensions",
  "analytics_rollup_runs",
  "idempotency_records",
  "regional_projection_sequences",
  "regional_projection_outbox",
  "background_jobs",
  "workspace_publishing_rules",
  "workspace_review_notices",
  "review_notice_deliveries",
  "github_installations",
  "github_installation_states",
] as const;

/** The most rows and the most bytes of row text that one request carries. */
export interface MigrationPortionLimit {
  readonly rows: number;
  readonly bytes: number;
}

// PostgreSQL refuses a jsonb array above 256 MB (error 54000), and jsonb can be
// several times larger than its text, so a portion stays far below that.
const defaultPortionLimit: MigrationPortionLimit = {
  rows: 2_000,
  bytes: 8 * 1024 * 1024,
};

const utf8 = new TextEncoder();

/**
 * Packs rows, in their order, into JSON arrays within the limit. A row that is
 * larger than the limit on its own gets a portion of its own.
 */
async function* rowPortions(
  rows: AsyncIterable<{ row_json: string }> | Iterable<{ row_json: string }>,
  limit: MigrationPortionLimit,
): AsyncGenerator<string> {
  let portion: string[] = [];
  let bytes = 0;
  for await (const { row_json: row } of rows) {
    const size = utf8.encode(row).byteLength;
    if (
      portion.length > 0 &&
      (portion.length >= limit.rows || bytes + size > limit.bytes)
    ) {
      yield `[${portion.join(",")}]`;
      portion = [];
      bytes = 0;
    }
    portion.push(row);
    bytes += size;
  }
  if (portion.length > 0) yield `[${portion.join(",")}]`;
}

type NamespaceColumn = "workspace_id" | "__ns" | "namespace";

interface DynamicNamespaceTable {
  readonly tableName: string;
  readonly namespaceColumn: "__ns" | "namespace";
}

interface DynamicTableColumn extends Record<string, unknown> {
  readonly column_name: string;
  readonly data_type: string;
  readonly not_null: boolean;
  readonly default_expression: string | null;
  readonly identity_kind: "" | "a" | "d";
  readonly generated_kind: "" | "s";
  readonly sequence_name: string | null;
  readonly sequence_data_type: "smallint" | "integer" | "bigint" | null;
  readonly sequence_start: string | null;
  readonly sequence_increment: string | null;
  readonly sequence_minimum: string | null;
  readonly sequence_maximum: string | null;
  readonly sequence_cache: string | null;
  readonly sequence_cycle: boolean | null;
}

interface DynamicTableConstraint extends Record<string, unknown> {
  readonly constraint_name: string;
  readonly constraint_type: "c" | "f" | "p" | "u" | "x";
  readonly definition: string;
}

interface DynamicTableIndex extends Record<string, unknown> {
  readonly index_name: string;
  readonly definition: string;
}

function identifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(value)) {
    throw new Error("WORKSPACE_MIGRATION_IDENTIFIER_INVALID");
  }
  return `"${value}"`;
}

function sequenceName(value: string): string {
  const match = /^public\.([a-z_][a-z0-9_]{0,62})$/u.exec(value);
  if (!match?.[1]) {
    throw new Error("WORKSPACE_MIGRATION_SEQUENCE_IDENTIFIER_INVALID");
  }
  return match[1];
}

function sequenceIdentifier(value: string): string {
  return `${identifier("public")}.${identifier(sequenceName(value))}`;
}

function sequenceOptions(
  column: DynamicTableColumn,
  options: { readonly includeDataType: boolean },
): string {
  const dataType = column.sequence_data_type;
  const start = column.sequence_start;
  const increment = column.sequence_increment;
  const minimum = column.sequence_minimum;
  const maximum = column.sequence_maximum;
  const cache = column.sequence_cache;
  const cycle = column.sequence_cycle;
  if (
    !dataType ||
    !start ||
    !increment ||
    !minimum ||
    !maximum ||
    !cache ||
    ![start, increment, minimum, maximum, cache].every((value) =>
      /^-?[0-9]+$/u.test(value),
    ) ||
    cycle === null
  ) {
    throw new Error("WORKSPACE_MIGRATION_SEQUENCE_OPTIONS_INVALID");
  }
  return `${options.includeDataType ? `AS ${dataType} ` : ""}START WITH ${start}
          INCREMENT BY ${increment}
          MINVALUE ${minimum}
          MAXVALUE ${maximum}
          CACHE ${cache}
          ${cycle ? "CYCLE" : "NO CYCLE"}`;
}

async function dynamicNamespaceTables(
  pool: MigrationSqlPool,
): Promise<DynamicNamespaceTable[]> {
  const result = await pool.query<{
    table_name: string;
    namespace_column: "__ns" | "namespace";
  }>(
    `SELECT table_name,
            CASE WHEN bool_or(column_name = '__ns') THEN '__ns'
                 ELSE 'namespace' END AS namespace_column
       FROM information_schema.columns
      WHERE table_schema = 'public'
      GROUP BY table_name
     HAVING bool_or(column_name = '__ns')
         OR (left(table_name, 9) = '__datafn_' AND
             bool_or(column_name = 'namespace'))
      ORDER BY table_name`,
  );
  return result.rows
    .filter(
      (row) =>
        !regionalTables.includes(row.table_name as (typeof regionalTables)[number]),
    )
    .map((row) => ({
      tableName: row.table_name,
      namespaceColumn: row.namespace_column,
    }));
}

async function dynamicTableColumns(
  database: MigrationSqlQueryable,
  tableName: string,
): Promise<readonly DynamicTableColumn[]> {
  return (
    await database.query<DynamicTableColumn>(
      `SELECT attribute.attname AS column_name,
              pg_catalog.format_type(attribute.atttypid, attribute.atttypmod)
                AS data_type,
              attribute.attnotnull AS not_null,
              pg_get_expr(default_value.adbin, default_value.adrelid)
                AS default_expression,
              attribute.attidentity AS identity_kind,
              attribute.attgenerated AS generated_kind,
              pg_get_serial_sequence(
                pg_catalog.format('%I.%I', namespace.nspname, relation.relname),
                attribute.attname
              ) AS sequence_name,
              pg_catalog.format_type(sequence_definition.seqtypid, NULL)
                AS sequence_data_type,
              sequence_definition.seqstart::text AS sequence_start,
              sequence_definition.seqincrement::text AS sequence_increment,
              sequence_definition.seqmin::text AS sequence_minimum,
              sequence_definition.seqmax::text AS sequence_maximum,
              sequence_definition.seqcache::text AS sequence_cache,
              sequence_definition.seqcycle AS sequence_cycle
         FROM pg_catalog.pg_attribute attribute
         JOIN pg_catalog.pg_class relation
           ON relation.oid = attribute.attrelid
         JOIN pg_catalog.pg_namespace namespace
           ON namespace.oid = relation.relnamespace
         LEFT JOIN pg_catalog.pg_attrdef default_value
           ON default_value.adrelid = attribute.attrelid
          AND default_value.adnum = attribute.attnum
         LEFT JOIN pg_catalog.pg_sequence sequence_definition
           ON sequence_definition.seqrelid = pg_catalog.to_regclass(
                pg_get_serial_sequence(
                  pg_catalog.format('%I.%I', namespace.nspname, relation.relname),
                  attribute.attname
                )
              )
        WHERE namespace.nspname = 'public'
          AND relation.relname = $1
          AND relation.relkind IN ('r', 'p')
          AND attribute.attnum > 0
          AND NOT attribute.attisdropped
        ORDER BY attribute.attnum`,
      [tableName],
    )
  ).rows;
}

function columnDefinition(column: DynamicTableColumn): string {
  let generated = "";
  if (column.generated_kind === "s") {
    if (!column.default_expression) {
      throw new Error("WORKSPACE_MIGRATION_DYNAMIC_COLUMN_GENERATION_INVALID");
    }
    generated = ` GENERATED ALWAYS AS (${column.default_expression}) STORED`;
  } else if (column.identity_kind === "a") {
    if (!column.sequence_name) {
      throw new Error("WORKSPACE_MIGRATION_IDENTITY_SEQUENCE_MISSING");
    }
    generated = ` GENERATED ALWAYS AS IDENTITY
      (SEQUENCE NAME ${sequenceIdentifier(column.sequence_name)}
       ${sequenceOptions(column, { includeDataType: false })})`;
  } else if (column.identity_kind === "d") {
    if (!column.sequence_name) {
      throw new Error("WORKSPACE_MIGRATION_IDENTITY_SEQUENCE_MISSING");
    }
    generated = ` GENERATED BY DEFAULT AS IDENTITY
      (SEQUENCE NAME ${sequenceIdentifier(column.sequence_name)}
       ${sequenceOptions(column, { includeDataType: false })})`;
  } else if (column.sequence_name) {
    generated = ` DEFAULT nextval('${sequenceIdentifier(column.sequence_name)}'::regclass)`;
  } else if (column.default_expression) {
    generated = ` DEFAULT ${column.default_expression}`;
  }
  return `${identifier(column.column_name)} ${column.data_type}${generated}${
    column.not_null ? " NOT NULL" : ""
  }`;
}

async function dynamicTableConstraints(
  database: MigrationSqlQueryable,
  tableName: string,
): Promise<readonly DynamicTableConstraint[]> {
  return (
    await database.query<DynamicTableConstraint>(
      `SELECT constraint_definition.conname AS constraint_name,
              constraint_definition.contype AS constraint_type,
              pg_get_constraintdef(constraint_definition.oid, true) AS definition
         FROM pg_catalog.pg_constraint constraint_definition
         JOIN pg_catalog.pg_class relation
           ON relation.oid = constraint_definition.conrelid
         JOIN pg_catalog.pg_namespace namespace
           ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'public'
          AND relation.relname = $1
        ORDER BY constraint_definition.conname`,
      [tableName],
    )
  ).rows;
}

async function dynamicTableIndexes(
  database: MigrationSqlQueryable,
  tableName: string,
): Promise<readonly DynamicTableIndex[]> {
  return (
    await database.query<DynamicTableIndex>(
      `SELECT indexname AS index_name, indexdef AS definition
         FROM pg_catalog.pg_indexes
        WHERE schemaname = 'public' AND tablename = $1
        ORDER BY indexname`,
      [tableName],
    )
  ).rows;
}

async function cloneDynamicTableColumns(
  source: MigrationSqlQueryable,
  target: MigrationSqlQueryable,
  tableName: string,
): Promise<void> {
  const columns = await dynamicTableColumns(source, tableName);
  if (columns.length === 0) {
    throw new Error(`WORKSPACE_MIGRATION_DYNAMIC_TABLE_SCHEMA_MISSING:${tableName}`);
  }
  for (const column of columns) {
    if (column.sequence_name && column.identity_kind === "") {
      await target.query(
        `CREATE SEQUENCE IF NOT EXISTS ${sequenceIdentifier(column.sequence_name)}
         ${sequenceOptions(column, { includeDataType: true })}`,
      );
      await target.query(
        `ALTER SEQUENCE ${sequenceIdentifier(column.sequence_name)}
         ${sequenceOptions(column, { includeDataType: true })}`,
      );
    }
  }
  await target.query(
    `CREATE TABLE IF NOT EXISTS ${identifier(tableName)}
       (${columns.map(columnDefinition).join(", ")})`,
  );
  let targetColumns = await dynamicTableColumns(target, tableName);
  for (const [index, column] of columns.entries()) {
    const targetColumn = targetColumns[index];
    if (
      column.identity_kind !== "" &&
      column.sequence_name &&
      targetColumn?.sequence_name &&
      targetColumn.sequence_name !== column.sequence_name
    ) {
      await target.query(
        `ALTER SEQUENCE ${sequenceIdentifier(targetColumn.sequence_name)}
           RENAME TO ${identifier(sequenceName(column.sequence_name))}`,
      );
    }
    if (column.sequence_name) {
      await target.query(
        `ALTER SEQUENCE ${sequenceIdentifier(column.sequence_name)}
         ${sequenceOptions(column, { includeDataType: true })}`,
      );
    }
    if (column.sequence_name && column.identity_kind === "") {
      await target.query(
        `ALTER SEQUENCE ${sequenceIdentifier(column.sequence_name)}
           OWNED BY ${identifier(tableName)}.${identifier(column.column_name)}`,
      );
    }
  }
  targetColumns = await dynamicTableColumns(target, tableName);
  if (JSON.stringify(targetColumns) !== JSON.stringify(columns)) {
    throw new Error(`WORKSPACE_MIGRATION_DYNAMIC_TABLE_SCHEMA_MISMATCH:${tableName}`);
  }
}

async function cloneDynamicTableConstraints(
  source: MigrationSqlQueryable,
  target: MigrationSqlQueryable,
  tableName: string,
  constraintType: "foreign" | "non-foreign",
): Promise<void> {
  const constraints = (await dynamicTableConstraints(source, tableName)).filter(
    (constraint) =>
      constraintType === "foreign"
        ? constraint.constraint_type === "f"
        : constraint.constraint_type !== "f",
  );
  const existingConstraintNames = new Set(
    (await dynamicTableConstraints(target, tableName)).map(
      (constraint) => constraint.constraint_name,
    ),
  );
  for (const constraint of constraints) {
    if (!existingConstraintNames.has(constraint.constraint_name)) {
      await target.query(
        `ALTER TABLE ${identifier(tableName)}
           ADD CONSTRAINT ${identifier(constraint.constraint_name)}
           ${constraint.definition}`,
      );
    }
  }
}

async function cloneDynamicTableIndexes(
  source: MigrationSqlQueryable,
  target: MigrationSqlQueryable,
  tableName: string,
): Promise<void> {
  const indexes = await dynamicTableIndexes(source, tableName);
  const existingIndexNames = new Set(
    (await dynamicTableIndexes(target, tableName)).map((index) => index.index_name),
  );
  for (const index of indexes) {
    if (!existingIndexNames.has(index.index_name)) {
      await target.query(index.definition);
    }
  }
}

async function assertDynamicTableSchema(
  source: MigrationSqlQueryable,
  target: MigrationSqlQueryable,
  tableName: string,
): Promise<void> {
  if (
    JSON.stringify(await dynamicTableConstraints(target, tableName)) !==
      JSON.stringify(await dynamicTableConstraints(source, tableName)) ||
    JSON.stringify(await dynamicTableIndexes(target, tableName)) !==
      JSON.stringify(await dynamicTableIndexes(source, tableName))
  ) {
    throw new Error(`WORKSPACE_MIGRATION_DYNAMIC_TABLE_SCHEMA_MISMATCH:${tableName}`);
  }
}

async function installDynamicMigrationFences(
  pool: MigrationSqlQueryable,
  tables: readonly DynamicNamespaceTable[],
): Promise<void> {
  for (const { tableName } of tables) {
    await pool.query(
      `CREATE OR REPLACE TRIGGER skillplane_fence_workspace_migration_write
       BEFORE INSERT OR UPDATE OR DELETE ON ${identifier(tableName)}
       FOR EACH ROW EXECUTE FUNCTION skillplane_fence_workspace_migration_write()`,
    );
  }
}

function migrationTables(dynamic: readonly DynamicNamespaceTable[]): readonly {
  readonly tableName: string;
  readonly namespaceColumn: NamespaceColumn;
}[] {
  return [
    ...regionalTables.map((tableName) => ({
      tableName,
      namespaceColumn: "workspace_id" as const,
    })),
    ...dynamic,
  ];
}

interface WritableTableColumn extends Record<string, unknown> {
  readonly column_name: string;
  readonly data_type: string;
  readonly is_identity: "YES" | "NO";
  readonly sequence_name: string | null;
  readonly sequence_increment: string | null;
  readonly sequence_cycle: boolean | null;
  readonly is_globally_unique: boolean;
}

interface DynamicForeignKeyColumn extends Record<string, unknown> {
  readonly constraint_name: string;
  readonly match_full: boolean;
  readonly column_name: string;
  readonly referenced_table_name: string;
  readonly referenced_column_name: string;
}

async function writableTableColumns(
  client: MigrationSqlQueryable,
  table: string,
): Promise<readonly WritableTableColumn[]> {
  return (
    await client.query<WritableTableColumn>(
      `SELECT attribute.attname AS column_name,
              pg_catalog.format_type(attribute.atttypid, attribute.atttypmod)
                AS data_type,
              CASE WHEN attribute.attidentity = '' THEN 'NO'
                   ELSE 'YES' END AS is_identity,
              pg_get_serial_sequence(
                pg_catalog.format('%I.%I', namespace.nspname, relation.relname),
                attribute.attname
              ) AS sequence_name,
              sequence_definition.seqincrement::text AS sequence_increment,
              sequence_definition.seqcycle AS sequence_cycle,
              EXISTS (
                SELECT 1
                  FROM pg_catalog.pg_index unique_index
                 WHERE unique_index.indrelid = relation.oid
                   AND unique_index.indisunique
                   AND unique_index.indpred IS NULL
                   AND unique_index.indexprs IS NULL
                   AND unique_index.indnkeyatts = 1
                   AND unique_index.indkey[0] = attribute.attnum
              ) AS is_globally_unique
         FROM pg_catalog.pg_attribute attribute
         JOIN pg_catalog.pg_class relation
           ON relation.oid = attribute.attrelid
         JOIN pg_catalog.pg_namespace namespace
           ON namespace.oid = relation.relnamespace
         LEFT JOIN pg_catalog.pg_sequence sequence_definition
           ON sequence_definition.seqrelid = pg_catalog.to_regclass(
                pg_get_serial_sequence(
                  pg_catalog.format('%I.%I', namespace.nspname, relation.relname),
                  attribute.attname
                )
              )
        WHERE namespace.nspname = 'public'
          AND relation.relname = $1
          AND attribute.attnum > 0
          AND NOT attribute.attisdropped
          AND attribute.attgenerated = ''
        ORDER BY attribute.attnum`,
      [table],
    )
  ).rows;
}

async function dynamicForeignKeyColumns(
  database: MigrationSqlQueryable,
  tableName: string,
): Promise<readonly DynamicForeignKeyColumn[]> {
  return (
    await database.query<DynamicForeignKeyColumn>(
      `SELECT constraint_definition.conname AS constraint_name,
              constraint_definition.confmatchtype = 'f' AS match_full,
              child_attribute.attname AS column_name,
              parent_relation.relname AS referenced_table_name,
              parent_attribute.attname AS referenced_column_name
         FROM pg_catalog.pg_constraint constraint_definition
         JOIN pg_catalog.pg_class child_relation
           ON child_relation.oid = constraint_definition.conrelid
         JOIN pg_catalog.pg_namespace child_namespace
           ON child_namespace.oid = child_relation.relnamespace
         JOIN pg_catalog.pg_class parent_relation
           ON parent_relation.oid = constraint_definition.confrelid
         JOIN pg_catalog.pg_namespace parent_namespace
           ON parent_namespace.oid = parent_relation.relnamespace
         JOIN LATERAL unnest(constraint_definition.conkey)
              WITH ORDINALITY AS child_key(attribute_number, position)
           ON true
         JOIN LATERAL unnest(constraint_definition.confkey)
              WITH ORDINALITY AS parent_key(attribute_number, position)
           ON parent_key.position = child_key.position
         JOIN pg_catalog.pg_attribute child_attribute
           ON child_attribute.attrelid = child_relation.oid
          AND child_attribute.attnum = child_key.attribute_number
         JOIN pg_catalog.pg_attribute parent_attribute
           ON parent_attribute.attrelid = parent_relation.oid
          AND parent_attribute.attnum = parent_key.attribute_number
        WHERE constraint_definition.contype = 'f'
          AND child_namespace.nspname = 'public'
          AND parent_namespace.nspname = 'public'
          AND child_relation.relname = $1
        ORDER BY constraint_definition.conname, child_key.position`,
      [tableName],
    )
  ).rows;
}

async function* portionsForWorkspace(
  client: MigrationSqlClient,
  table: string,
  workspaceId: string,
  namespaceColumn: NamespaceColumn,
  limit: MigrationPortionLimit,
): AsyncGenerator<string> {
  const sql = `SELECT to_jsonb(${identifier(table)})::text AS value
                 FROM ${identifier(table)}
                WHERE ${identifier(namespaceColumn)} = $1`;
  for await (const { json } of readRowImagePortions<{ json: string }>(
    client, sql, [workspaceId], limit, "json",
  )) yield json;
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error("WORKSPACE_MIGRATION_METADATA_MISSING");
  }
  return value;
}

interface DynamicKeyColumn {
  readonly table: string;
  readonly column: WritableTableColumn;
}

type DynamicKeyRoots = ReadonlyMap<string, DynamicKeyColumn>;
const columnKey = (table: string, column: string): string => `${table}.${column}`;

/** Resolve shared PK/FK chains before choosing any replacement values. */
function dynamicKeyRoots(
  tables: readonly string[],
  columns: ReadonlyMap<string, readonly WritableTableColumn[]>,
  foreignKeys: ReadonlyMap<string, readonly DynamicForeignKeyColumn[]>,
): DynamicKeyRoots {
  const nodes = new Map<string, DynamicKeyColumn>();
  for (const tableName of tables) {
    for (const column of columns.get(tableName) ?? []) {
      nodes.set(columnKey(tableName, column.column_name), { table: tableName, column });
    }
  }
  const roots = new Map<string, DynamicKeyColumn>();
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const resolve = (key: string): DynamicKeyColumn | undefined => {
    if (visited.has(key)) return roots.get(key);
    const node = nodes.get(key);
    if (!node) return undefined;
    if (visiting.has(key)) throw new Error("WORKSPACE_MIGRATION_KEY_CYCLE_UNSUPPORTED");
    visiting.add(key);
    let root: DynamicKeyColumn | undefined;
    for (const foreignKey of foreignKeys.get(node.table) ?? []) {
      if (foreignKey.column_name !== node.column.column_name) continue;
      const referenced = resolve(
        columnKey(foreignKey.referenced_table_name, foreignKey.referenced_column_name),
      );
      if (root && referenced && root !== referenced) {
        throw new Error("WORKSPACE_MIGRATION_KEY_RELATIONSHIP_UNSUPPORTED");
      }
      root ??= referenced;
    }
    if (!root && node.column.sequence_name && node.column.is_globally_unique)
      root = node;
    if (root) roots.set(key, root);
    visiting.delete(key);
    visited.add(key);
    return root;
  };
  for (const key of nodes.keys()) resolve(key);
  return roots;
}

/** Describes the columns that share a replacement key during a namespace move. */
export async function readDynamicMigrationKeys(
  client: MigrationSqlQueryable,
  tables: readonly string[],
) {
  const columns = new Map<string, readonly WritableTableColumn[]>();
  const foreignKeys = new Map<string, readonly DynamicForeignKeyColumn[]>();
  for (const table of tables) {
    columns.set(table, await writableTableColumns(client, table));
    foreignKeys.set(table, await dynamicForeignKeyColumns(client, table));
  }
  const roots = dynamicKeyRoots(tables, columns, foreignKeys);
  return tables.flatMap((tableName) =>
    (columns.get(tableName) ?? []).flatMap((column) => {
      const root = roots.get(columnKey(tableName, column.column_name));
      return root ? [{
        table: tableName,
        column: column.column_name,
        rootTable: root.table,
        rootColumn: root.column.column_name,
        increment: required(root.column.sequence_increment),
        sequence: column.sequence_name ? sequenceIdentifier(column.sequence_name) : null,
        sequenceIncrement: column.sequence_increment,
      }] : [];
    }),
  );
}

/** ALTER ... RESTART replaces sequence storage, invalidating other backends' caches. */
async function restartSequenceBeyond(
  client: MigrationSqlClient,
  column: WritableTableColumn,
  boundary: bigint,
): Promise<void> {
  if (!column.sequence_name || !column.sequence_increment) return;
  if (column.sequence_cycle)
    throw new Error("WORKSPACE_MIGRATION_CYCLING_SEQUENCE_UNSUPPORTED");
  const next = boundary + BigInt(column.sequence_increment);
  await client.query(
    `ALTER SEQUENCE ${sequenceIdentifier(column.sequence_name)} RESTART WITH ${next.toString()}`,
  );
}

async function sequenceBoundary(
  client: MigrationSqlClient,
  table: string,
  column: WritableTableColumn,
  increment: bigint,
  arriving?: AsyncIterable<string>,
): Promise<bigint | undefined> {
  const aggregate = increment > 0n ? "max" : "min";
  let boundary: bigint | undefined;
  const include = (value: string | null | undefined): void => {
    if (value == null) return;
    const extreme = BigInt(value);
    if (
      boundary === undefined ||
      (increment > 0n ? extreme > boundary : extreme < boundary)
    )
      boundary = extreme;
  };
  const present = await client.query<{ extreme: string | null }>(
    `SELECT ${aggregate}(${identifier(column.column_name)}::bigint)::text AS extreme
       FROM ${identifier(table)}`,
  );
  include(present.rows[0]?.extreme);
  for await (const portion of arriving ?? []) {
    const arriving = await client.query<{ extreme: string | null }>(
      `SELECT ${aggregate}((value ->> $2)::bigint)::text AS extreme
         FROM jsonb_array_elements($1::jsonb)`,
      [portion, column.column_name],
    );
    include(arriving.rows[0]?.extreme);
  }
  if (column.sequence_name) {
    if (column.sequence_cycle)
      throw new Error("WORKSPACE_MIGRATION_CYCLING_SEQUENCE_UNSUPPORTED");
    if (BigInt(column.sequence_increment ?? "0") * increment <= 0n) {
      throw new Error("WORKSPACE_MIGRATION_SEQUENCE_DIRECTION_UNSUPPORTED");
    }
    const state = await client.query<{ last_value: string }>(
      `SELECT last_value::text FROM ${sequenceIdentifier(column.sequence_name)}`,
    );
    include(required(state.rows[0]).last_value);
  }
  return boundary;
}

async function reserveDynamicKeyMappings(
  client: MigrationSqlClient,
  roots: DynamicKeyRoots,
  columns: ReadonlyMap<string, readonly WritableTableColumn[]>,
  portions: (table: string) => AsyncIterable<string>,
): Promise<void> {
  for (const root of new Set(roots.values())) {
    const increment = BigInt(required(root.column.sequence_increment));
    let boundary: bigint | undefined;
    // Include descendant sequences: a shared child key may already have issued
    // values that its parent sequence has not reached yet.
    for (const [key, candidate] of roots) {
      if (candidate !== root) continue;
      const [table, name] = key.split(".") as [string, string];
      const column = required(
        columns.get(table)?.find((value) => value.column_name === name),
      );
      const extreme = await sequenceBoundary(
        client,
        table,
        column,
        increment,
        portions(table),
      );
      if (
        extreme !== undefined &&
        (boundary === undefined ||
          (increment > 0n ? extreme > boundary : extreme < boundary))
      )
        boundary = extreme;
    }
    await restartSequenceBeyond(client, root.column, required(boundary));
    for await (const portion of portions(root.table)) {
      await client.query(
        `INSERT INTO pg_temp.skillplane_workspace_migration_key_map
           (table_name, column_name, old_value, new_value)
         SELECT $1, $2, value ->> $2, nextval($4::regclass)::text
           FROM jsonb_array_elements($3::jsonb)
          WHERE value ->> $2 IS NOT NULL`,
        [root.table, root.column.column_name, portion, root.column.sequence_name],
      );
    }
  }
}

async function* remapPortions(
  client: MigrationSqlClient,
  table: string,
  portions: AsyncIterable<string>,
  columns: readonly WritableTableColumn[],
  roots: DynamicKeyRoots,
  limit: MigrationPortionLimit,
): AsyncGenerator<string> {
  const mapped = columns.filter((column) =>
    roots.has(columnKey(table, column.column_name)),
  );
  if (mapped.length === 0) {
    yield* portions;
    return;
  }
  const names: string[] = [];
  const parameter = (value: string): string => {
    names.push(value);
    // $1 is the portion of rows.
    return `$${(names.length + 1).toString()}`;
  };
  const patches = mapped.map((column) => {
    const root = required(roots.get(columnKey(table, column.column_name)));
    const name = parameter(column.column_name);
    return `jsonb_build_object(${name}::text,
      (SELECT mapping.new_value::${column.data_type}
         FROM pg_temp.skillplane_workspace_migration_key_map mapping
        WHERE mapping.table_name = ${parameter(root.table)}
          AND mapping.column_name = ${parameter(root.column.column_name)}
          AND mapping.old_value = source_row.value ->> ${name}))`;
  });
  const remap = `SELECT (value || ${patches.join(" || ")})::text AS row_json,
            EXISTS (SELECT 1 FROM jsonb_each(value || ${patches.join(" || ")}) entry
                     WHERE entry.value = 'null'::jsonb
                       AND value -> entry.key IS DISTINCT FROM 'null'::jsonb) AS missing
       FROM jsonb_array_elements($1::jsonb) source_row(value)`;
  for await (const portion of portions) {
    const result = await client.query<{ row_json: string; missing: boolean }>(remap, [
      portion,
      ...names,
    ]);
    if (result.rows.some((row) => row.missing)) {
      throw new Error("WORKSPACE_MIGRATION_REFERENCED_KEY_OUTSIDE_WORKSPACE");
    }
    yield* rowPortions(result.rows, limit);
  }
}

async function insertRows(
  client: MigrationSqlClient,
  table: string,
  portions: AsyncIterable<string>,
  columns: readonly WritableTableColumn[],
): Promise<void> {
  await client.query("TRUNCATE pg_temp.skillplane_workspace_migration_expected_rows");
  const names = columns.map((column) => identifier(column.column_name)).join(", ");
  const overriding = columns.some((column) => column.is_identity === "YES")
    ? " OVERRIDING SYSTEM VALUE"
    : "";
  for await (const portion of portions) {
    await client.query(
      `INSERT INTO pg_temp.skillplane_workspace_migration_expected_rows (value)
       SELECT value::text FROM jsonb_array_elements($1::jsonb)`,
      [portion],
    );
    if (columns.length) await client.query(
      `INSERT INTO ${identifier(table)} (${names})${overriding}
       SELECT ${names}
         FROM jsonb_populate_recordset(NULL::${identifier(table)}, $1::jsonb)`,
      [portion],
    );
  }
}

/**
 * The count and checksum that `checksum` reports for a table with these rows.
 * The separate expected row images were staged by insertRows in this transaction.
 */
function checksumRows(
  client: MigrationSqlClient,
  limit: MigrationPortionLimit,
) {
  return checksumOrderedRows(
    client,
    "SELECT value FROM pg_temp.skillplane_workspace_migration_expected_rows",
    [],
    checksumPortionRows,
    limit.bytes,
  );
}

async function verifyForeignKeys(
  client: MigrationSqlClient,
  table: DynamicNamespaceTable,
  keys: readonly DynamicForeignKeyColumn[],
  workspaceId: string,
  tables: readonly { tableName: string; namespaceColumn: NamespaceColumn }[],
): Promise<void> {
  for (const name of new Set(keys.map((key) => key.constraint_name))) {
    const parts = keys.filter((key) => key.constraint_name === name);
    const present = parts.map(
      (key) => `child.${identifier(key.column_name)} IS NOT NULL`,
    );
    const equality = parts.map(
      (key) =>
        `parent.${identifier(key.referenced_column_name)} = child.${identifier(key.column_name)}`,
    );
    const parent = tables.find(
      (candidate) => candidate.tableName === required(parts[0]).referenced_table_name,
    );
    if (!parent) throw new Error("WORKSPACE_MIGRATION_FOREIGN_KEY_PARENT_UNSCOPED");
    equality.push(`parent.${identifier(parent.namespaceColumn)} = $1`);
    const partialNull = required(parts[0]).match_full
      ? `((${present.join(" OR ")}) AND NOT (${present.join(" AND ")})) OR`
      : "";
    const broken = await client.query<{ broken: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ${identifier(table.tableName)} child
        WHERE child.${identifier(table.namespaceColumn)} = $1
          AND (${partialNull} ((${present.join(" AND ")}) AND NOT EXISTS (
            SELECT 1 FROM ${identifier(required(parts[0]).referenced_table_name)} parent
             WHERE ${equality.join(" AND ")})))) AS broken`,
      [workspaceId],
    );
    if (broken.rows[0]?.broken)
      throw new Error(`WORKSPACE_MIGRATION_FOREIGN_KEY_INVALID:${name}`);
  }
}

function checksum(
  client: MigrationSqlClient,
  table: string,
  workspaceId: string,
  namespaceColumn: NamespaceColumn,
  limit: MigrationPortionLimit,
): Promise<{ count: string; checksum: string }> {
  return checksumOrderedRows(
    client,
    `SELECT to_jsonb(row_value)::text AS value
       FROM ${identifier(table)} row_value
      WHERE ${identifier(namespaceColumn)} = $1`,
    [workspaceId],
    checksumPortionRows,
    limit.bytes,
  );
}

async function checksumInSnapshot(
  pool: MigrationSqlPool,
  table: string,
  workspaceId: string,
  namespaceColumn: NamespaceColumn,
  limit: MigrationPortionLimit,
): ReturnType<typeof checksum> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await checksum(client, table, workspaceId, namespaceColumn, limit);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function digest(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", copy.buffer))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * An installation is unique per regional database, so a workspace cannot move
 * into a cell where another workspace already binds one of its installations.
 */
async function assertGithubInstallationsFree(
  source: MigrationSqlQueryable,
  target: MigrationSqlQueryable,
  workspaceId: string,
): Promise<void> {
  const installations = await source.query<{ installation_id: string }>(
    `SELECT installation_id::text AS installation_id
       FROM github_installations
      WHERE workspace_id = $1`,
    [workspaceId],
  );
  if (installations.rows.length === 0) return;
  const taken = await target.query(
    `SELECT 1
       FROM github_installations
      WHERE installation_id = ANY($1::bigint[]) AND workspace_id <> $2
      LIMIT 1`,
    [installations.rows.map((row) => row.installation_id), workspaceId],
  );
  if (taken.rows.length > 0) {
    throw new Error("WORKSPACE_MIGRATION_GITHUB_INSTALLATION_CONFLICT");
  }
}

/** Concrete, retry-safe PostgreSQL and object-store implementation of a fenced move. */
export class PostgresWorkspaceMigrationOperations implements WorkspaceMigrationOperations {
  private quiescedSource: MigrationSqlClient | null = null;
  private sourceQuiesced = false;
  private expectedDatabaseChecks = new Map<
    string,
    { count: string; checksum: string }
  >();

  constructor(
    private readonly source: MigrationSqlPool,
    private readonly target: MigrationSqlPool,
    private readonly control: MigrationSqlPool,
    private readonly sourceObjects: WorkspaceMigrationObjectStore,
    private readonly targetObjects: WorkspaceMigrationObjectStore,
    private readonly portionLimit: MigrationPortionLimit = defaultPortionLimit,
  ) {}

  private async pendingOutboxes(workspaceId: string): Promise<number> {
    const projection = await this.source.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM regional_projection_outbox
        WHERE workspace_id = $1 AND processed_at IS NULL`,
      [workspaceId],
    );
    const outboxExists = await this.source.query<{ present: boolean }>(
      `SELECT to_regclass('public.__datafn_permission_directory_outbox')
                IS NOT NULL AS present`,
    );
    const datafnCount = outboxExists.rows[0]?.present
      ? (
          await this.source.query<{ count: string }>(
            `SELECT count(*)::text AS count
               FROM __datafn_permission_directory_outbox
              WHERE namespace = $1`,
            [workspaceId],
          )
        ).rows[0]?.count
      : "0";
    return Number(projection.rows[0]?.count ?? "0") + Number(datafnCount ?? "0");
  }

  async prepareSource(workspaceId: string): Promise<void> {
    // Refuse a colliding move before the source is fenced.
    await assertGithubInstallationsFree(this.source, this.target, workspaceId);
    await this.waitForOutboxes(workspaceId);
  }

  private async waitForOutboxes(workspaceId: string): Promise<void> {
    const deadline = Date.now() + 75_000;
    while ((await this.pendingOutboxes(workspaceId)) > 0) {
      if (Date.now() >= deadline) {
        throw new Error("WORKSPACE_MIGRATION_OUTBOX_NOT_DRAINED");
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  async quiesceSource(context: DatafnNamespaceMigrationContext): Promise<void> {
    if (this.sourceQuiesced) return;
    const dynamic = await dynamicNamespaceTables(this.source);
    await installDynamicMigrationFences(this.source, dynamic);
    await this.source.query(
      `INSERT INTO regional_workspace_migration_fences
         (workspace_id, source_epoch, fenced_at)
       VALUES ($1, $2, now())
       ON CONFLICT (workspace_id)
       DO UPDATE SET source_epoch = EXCLUDED.source_epoch, fenced_at = now()`,
      [context.namespace, context.sourceEpoch],
    );
    // The trigger holds a shared lock on this workspace's durable fence row
    // for every accepted DML transaction. Raising the row above waits for all
    // pre-fence writes in this namespace without blocking unrelated tenants.
    this.sourceQuiesced = true;
  }

  async drainOutboxes(context: DatafnNamespaceMigrationContext): Promise<void> {
    // This is the authoritative drain: quiesceSource has installed the
    // database fence and drained pre-fence DML, so no accepted workspace write
    // can enqueue another event. Drain-table mutations remain permitted so
    // consumers can settle a write that committed in the narrow window between
    // the optimistic pre-drain and the placement CAS. Retain the source
    // snapshot only after those acknowledgements converge.
    await this.waitForOutboxes(context.namespace);
    if (this.quiescedSource) return;
    if (!this.sourceQuiesced) {
      throw new Error("WORKSPACE_MIGRATION_SOURCE_NOT_QUIESCED");
    }
    const client = await this.source.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await client.query("SELECT count(*) FROM skills WHERE workspace_id = $1", [
        context.namespace,
      ]);
      this.quiescedSource = client;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      throw error;
    }
  }

  async copyDatabase(context: DatafnNamespaceMigrationContext): Promise<void> {
    const source = this.quiescedSource;
    if (!source) throw new Error("WORKSPACE_MIGRATION_SOURCE_NOT_QUIESCED");
    const target = await this.target.connect();
    const dynamic = await dynamicNamespaceTables(this.source);
    const tables = migrationTables(dynamic);
    const namespaceColumns = new Map(tables.map(({ tableName, namespaceColumn }) => [
      tableName, namespaceColumn,
    ]));
    // drainOutboxes holds the write-stop REPEATABLE READ snapshot. Reopening
    // a cursor for key mapping or the copy sees the same source rows and order.
    const portions = (table: string) => portionsForWorkspace(
      source, table, context.namespace, required(namespaceColumns.get(table)), this.portionLimit,
    );
    try {
      await target.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      this.expectedDatabaseChecks.clear();
      // The copied rows must stay inert until resumeTarget activates this
      // generation. A pending source fence keeps target-cell maintenance, such
      // as the background job drainer, from acting on (and changing) them
      // before the move verifies; it is committed atomically with the copy.
      await target.query(
        `INSERT INTO regional_workspace_migration_fences
           (workspace_id, source_epoch, fenced_at)
         VALUES ($1, $2, now())
         ON CONFLICT (workspace_id)
         DO UPDATE SET source_epoch = EXCLUDED.source_epoch, fenced_at = now()`,
        [context.namespace, context.movingEpoch],
      );
      // Take table locks before sequence DDL. READ COMMITTED observes writers
      // that committed while these locks were being acquired.
      for (const table of [...dynamic].sort((a, b) =>
        a.tableName.localeCompare(b.tableName),
      )) {
        const exists = await target.query<{ present: boolean }>(
          "SELECT to_regclass($1) IS NOT NULL AS present",
          [table.tableName],
        );
        if (exists.rows[0]?.present) {
          await target.query(
            `LOCK TABLE ${identifier(table.tableName)} IN SHARE ROW EXCLUSIVE MODE`,
          );
        }
      }
      // Block target-cell binds until the copy commits, then recheck: a bind
      // that landed after prepareSource fails the move instead of the insert.
      await target.query("LOCK TABLE github_installations IN SHARE ROW EXCLUSIVE MODE");
      await assertGithubInstallationsFree(source, target, context.namespace);
      for (const table of dynamic) {
        await cloneDynamicTableColumns(source, target, table.tableName);
      }
      // Create every table before adding foreign keys because one dynamic
      // DataFn table may reference another table discovered later.
      for (const table of dynamic) {
        await cloneDynamicTableConstraints(
          source,
          target,
          table.tableName,
          "non-foreign",
        );
      }
      for (const table of dynamic) {
        await cloneDynamicTableConstraints(source, target, table.tableName, "foreign");
      }
      for (const table of dynamic) {
        await cloneDynamicTableIndexes(source, target, table.tableName);
        await assertDynamicTableSchema(source, target, table.tableName);
      }
      await installDynamicMigrationFences(target, dynamic);
      await target.query(
        `CREATE TEMPORARY TABLE skillplane_workspace_migration_key_map (
           table_name text NOT NULL,
           column_name text NOT NULL,
           old_value text NOT NULL,
           new_value text NOT NULL,
           PRIMARY KEY (table_name, column_name, old_value)
         ) ON COMMIT DROP`,
      );
      await target.query(
        `CREATE TEMPORARY TABLE skillplane_workspace_migration_expected_rows (
           value text NOT NULL
         ) ON COMMIT DROP`,
      );
      const columnsByTable = new Map<string, readonly WritableTableColumn[]>();
      const foreignKeysByTable = new Map<string, readonly DynamicForeignKeyColumn[]>();
      for (const table of tables) {
        const columns = await writableTableColumns(target, table.tableName);
        columnsByTable.set(table.tableName, columns);
      }
      for (const table of dynamic) {
        const foreignKeys = await dynamicForeignKeyColumns(source, table.tableName);
        foreignKeysByTable.set(table.tableName, foreignKeys);
      }
      const roots = dynamicKeyRoots(
        dynamic.map(({ tableName }) => tableName),
        columnsByTable,
        foreignKeysByTable,
      );
      // Lock every sequence before observing last_value. Table locks alone do
      // not block standalone nextval calls. A no-op ALTER takes the sequence
      // DDL lock without rewinding it; keep it until the copy commits.
      const sequences = new Map<string, WritableTableColumn>();
      for (const columns of columnsByTable.values()) {
        for (const column of columns) {
          if (column.sequence_name) sequences.set(column.sequence_name, column);
        }
      }
      for (const [name, column] of [...sequences].sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        await target.query(
          `ALTER SEQUENCE ${sequenceIdentifier(name)} INCREMENT BY ${required(column.sequence_increment)}`,
        );
      }

      // Preserve the source row image exactly. Application triggers derive
      // search fields and timestamps as related rows arrive, which would make
      // a logically identical copy fail the stable checksum. Sequence-backed
      // dynamic keys are the exception: reserve fresh target-cell values and
      // rewrite their foreign keys so unrelated workspaces cannot collide.
      // This setting is transaction-local and the complete copy is verified
      // before commit is promoted through placement.
      await target.query("SET LOCAL session_replication_role = replica");
      await target.query("SET CONSTRAINTS ALL DEFERRED");
      for (const table of tables.toReversed()) {
        await target.query(
          `DELETE FROM ${identifier(table.tableName)} WHERE ${identifier(table.namespaceColumn)} = $1`,
          [context.namespace],
        );
      }
      await reserveDynamicKeyMappings(
        target,
        roots,
        columnsByTable,
        portions,
      );
      for (const table of tables) {
        const columns = columnsByTable.get(table.tableName) ?? [];
        const expected = remapPortions(
          target,
          table.tableName,
          portions(table.tableName),
          columns,
          roots,
          this.portionLimit,
        );
        await insertRows(target, table.tableName, expected, columns);
        this.expectedDatabaseChecks.set(
          table.tableName,
          await checksumRows(target, this.portionLimit),
        );
      }
      for (const table of dynamic) {
        await verifyForeignKeys(
          target,
          table,
          foreignKeysByTable.get(table.tableName) ?? [],
          context.namespace,
          tables,
        );
      }
      for (const table of tables) {
        for (const column of columnsByTable.get(table.tableName) ?? []) {
          if (!column.sequence_name) continue;
          const boundary = await sequenceBoundary(
            target,
            table.tableName,
            column,
            BigInt(required(column.sequence_increment)),
          );
          await restartSequenceBeyond(target, column, required(boundary));
        }
        const expected = required(this.expectedDatabaseChecks.get(table.tableName));
        const actual = await checksum(
          target,
          table.tableName,
          context.namespace,
          table.namespaceColumn,
          this.portionLimit,
        );
        if (expected.count !== actual.count || expected.checksum !== actual.checksum) {
          throw new Error(`WORKSPACE_MIGRATION_ROW_IMAGE_MISMATCH:${table.tableName}`);
        }
      }
      await target.query("COMMIT");
    } catch (error) {
      await target.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      target.release();
    }
  }

  private async bundleKeys(workspaceId: string): Promise<string[]> {
    const source = this.quiescedSource ?? this.source;
    const result = await source.query<{ r2_object_key: string }>(
      `SELECT DISTINCT r2_object_key
         FROM skill_versions
        WHERE workspace_id = $1
        ORDER BY r2_object_key`,
      [workspaceId],
    );
    return result.rows.map((row) => row.r2_object_key);
  }

  async copyBundles(context: DatafnNamespaceMigrationContext, rollbackDrill = false): Promise<void> {
    await mapBundleBatches(await this.bundleKeys(context.namespace), async (key) => {
      const targetKey = rollbackDrill ? `migration-drill/${String(context.movingEpoch)}/${key}` : key;
      await this.targetObjects.put(targetKey, await this.sourceObjects.read(key));
    });
  }

  async verifyDatabase(
    context: DatafnNamespaceMigrationContext,
  ): Promise<readonly MigrationCheck[]> {
    const dynamic = await dynamicNamespaceTables(this.source);
    if (this.expectedDatabaseChecks.size === 0) {
      // A restarted cutover verifies completed moves without copying again.
      // Only v2 checks contain complete row images, including remapped keys.
      const recorded = await this.control.query<{
        evidence: { checks?: MigrationCheck[] };
      }>(
        `SELECT evidence FROM workspace_migration_runs
          WHERE workspace_id = $1 AND target_region_id = $2 AND final_epoch = $3
            AND (status = 'completed' OR (status = 'running' AND phase = 'completion-pending'))
            AND evidence->>'workspaceId' = $1
            AND evidence->>'targetRegionId' = $2
            AND evidence->>'finalEpoch' = $3::text
          ORDER BY updated_at DESC LIMIT 1`,
        [context.namespace, context.targetRegionId, context.movingEpoch],
      );
      for (const check of recorded.rows[0]?.evidence.checks ?? []) {
        if (
          !check.name.startsWith("database:v2:") ||
          !check.matched ||
          typeof check.source !== "string" ||
          check.source !== check.target
        )
          continue;
        const match = /^(\d+):([a-f0-9]{32})$/u.exec(check.source);
        if (match)
          this.expectedDatabaseChecks.set(check.name.slice("database:v2:".length), {
            count: required(match[1]),
            checksum: required(match[2]),
          });
      }
    }
    const checks: MigrationCheck[] = [];
    for (const table of migrationTables(dynamic)) {
      // Older moves without complete recorded evidence must match the original
      // source exactly. Never infer equivalence by excluding identity columns.
      const args = [
        table.tableName, context.namespace, table.namespaceColumn, this.portionLimit,
      ] as const;
      const expected = this.expectedDatabaseChecks.get(table.tableName) ?? (
        this.quiescedSource
          ? await checksum(this.quiescedSource, ...args)
          : await checksumInSnapshot(this.source, ...args)
      );
      const target = await checksumInSnapshot(
        this.target,
        ...args,
      );
      checks.push({
        name: `database:v2:${table.tableName}`,
        source: `${expected.count}:${expected.checksum}`,
        target: `${target.count}:${target.checksum}`,
        matched:
          expected.count === target.count && expected.checksum === target.checksum,
      });
    }
    return checks;
  }

  async verifyBundles(
    context: DatafnNamespaceMigrationContext,
    rollbackDrill = false,
  ): Promise<readonly MigrationCheck[]> {
    return mapBundleBatches(await this.bundleKeys(context.namespace), async (key) => {
      const [source, target] = await Promise.all([
        this.sourceObjects.read(key),
        this.targetObjects.read(rollbackDrill ? `migration-drill/${String(context.movingEpoch)}/${key}` : key),
      ]);
      const [sourceDigest, targetDigest] = await Promise.all([
        digest(source),
        digest(target),
      ]);
      return {
        name: `bundle:${key}`,
        source: sourceDigest,
        target: targetDigest,
        matched: sourceDigest === targetDigest,
      };
    });
  }

  async rebuildGlobalResourceDirectory(
    context: DatafnNamespaceMigrationContext,
  ): Promise<void> {
    await this.rebuildGlobalResourceDirectoryFrom(this.target, context);
  }

  private async rebuildGlobalResourceDirectoryFrom(
    database: MigrationSqlQueryable,
    context: DatafnNamespaceMigrationContext,
  ): Promise<void> {
    for (const [resourceType, table] of [
      ["skill", "skills"],
      ["skill_version", "skill_versions"],
      ["context", "skill_contexts"],
      ["context_note", "context_notes"],
    ] as const) {
      const resources = await database.query<{ id: string }>(
        `SELECT id FROM ${identifier(table)} WHERE workspace_id = $1 ORDER BY id`,
        [context.namespace],
      );
      const ids = resources.rows.map((resource) => resource.id);
      for (let index = 0; index < ids.length; index += this.portionLimit.rows) {
        await this.control.query(
          `INSERT INTO resource_routing_directory
             (resource_type, resource_id, workspace_id, state, updated_at)
           SELECT $1, resource_id, $3, 'active', now()
             FROM unnest($2::text[]) AS resource(resource_id)
           ON CONFLICT (resource_type, resource_id)
           DO UPDATE SET workspace_id = EXCLUDED.workspace_id,
                         state = 'active', updated_at = now()`,
          [
            resourceType,
            ids.slice(index, index + this.portionLimit.rows),
            context.namespace,
          ],
        );
      }
    }
  }

  async warmTarget(context: DatafnNamespaceMigrationContext): Promise<void> {
    await this.target.query("SELECT count(*) FROM skills WHERE workspace_id = $1", [
      context.namespace,
    ]);
  }

  private async releaseSource(): Promise<void> {
    const source = this.quiescedSource;
    this.quiescedSource = null;
    this.sourceQuiesced = false;
    if (source) {
      await source.query("COMMIT").catch(async () => {
        await source.query("ROLLBACK").catch(() => undefined);
      });
      source.release();
    }
  }

  async resumeTarget(context: DatafnNamespaceMigrationContext): Promise<void> {
    // A cell can become the target after having previously been the source.
    // Open a new active generation before the placement becomes active again.
    // A recovery lease may advance the final placement epoch further. The
    // moving epoch is therefore a lower bound for this ownership generation.
    await this.target.query(
      `INSERT INTO regional_workspace_migration_fences
         (workspace_id, source_epoch, active_epoch, fenced_at)
       VALUES ($1, 0, $2, now())
       ON CONFLICT (workspace_id)
       DO UPDATE SET source_epoch = 0,
                     active_epoch = GREATEST(
                       regional_workspace_migration_fences.active_epoch,
                       EXCLUDED.active_epoch
                     ),
                     fenced_at = now()`,
      [context.namespace, context.movingEpoch + 1],
    );
    // Keep the source-cell fence as a tombstone. It rejects even an old
    // repeatable-read transaction which reaches DML after activation.
    await this.releaseSource();
  }

  async rollbackSource(
    context: DatafnNamespaceMigrationContext & { readonly cause: unknown },
    rollbackDrill = false,
  ): Promise<void> {
    try {
      const dynamic = await dynamicNamespaceTables(this.target);
      const tables = migrationTables(dynamic);
      const client = await this.target.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query("SET CONSTRAINTS ALL DEFERRED");
        for (const table of tables.toReversed()) {
          await client.query(
            `DELETE FROM ${identifier(table.tableName)} WHERE ${identifier(table.namespaceColumn)} = $1`,
            [context.namespace],
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      // A timed-out DELETE may still run after the final copy starts.
      if (rollbackDrill)
        await mapBundleBatches(await this.bundleKeys(context.namespace), (key) =>
          this.targetObjects.delete(`migration-drill/${String(context.movingEpoch)}/${key}`),
        );
      await this.rebuildGlobalResourceDirectoryFrom(this.source, context);
      await this.releaseSource();
      await this.source.query(
        `UPDATE regional_workspace_migration_fences
            SET source_epoch = 0,
                active_epoch = GREATEST(active_epoch, $2),
                fenced_at = now()
          WHERE workspace_id = $1`,
        [context.namespace, context.movingEpoch + 1],
      );
    } catch (error) {
      // Release the retained snapshot connection, but leave the durable source
      // fence raised so recovery cannot resume writes after partial cleanup.
      await this.releaseSource();
      throw error;
    }
  }
}
