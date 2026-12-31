#!/usr/bin/env node
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import {
  assertOnlyKeptRegionalTables,
  readTopologyMove,
} from "../packages/db/dist/src/topology-kept-tables.js";
import {
  loadMigrations,
  migrationHashMatches,
} from "../packages/db/dist/src/migrate.js";
import {
  GLOBAL_CONTROL_TABLES,
  REGIONAL_WORKSPACE_TABLES,
} from "../packages/control-plane/dist/table-ownership.js";
import { globalPublishedBundleKey } from "../packages/control-plane/dist/publication.js";
import { readDynamicMigrationKeys } from "../packages/control-plane/dist/concrete-migration.js";
import {
  checksumPortionBytes,
  checksumPortionRows,
  readPostgresRows as readSnapshotRows,
  RowChecksum,
  rowChecksumBytes,
  rowImageFetchSize,
} from "../packages/control-plane/dist/postgres-row-checksum.js";
import {
  readDatabaseSnapshot,
  readSnapshotColumns,
  quoteSnapshotIdentifier,
} from "./lib/database-snapshot.mjs";
import {
  assertComparisonMatchesMove,
  comparisonFingerprint,
  readTopologyBefore,
  writePrivateComparisonFile,
  writeTopologyBefore,
} from "./lib/topology-comparison.mjs";
import {
  addedColumns,
  addedTableColumns,
  assertAuditedMigrations,
  assertRateLimitBackfill,
  assertWorkspaceMigrationRuns,
  atomicRateLimitMigration,
  cannotCheck,
  oauthCutoverColumns,
  readRateLimitWindows,
} from "./lib/topology-intended-changes.mjs";
import {
  isMain,
  productionBucket,
  requireCleanSourceRevision,
  requireEnvironment,
  sha256,
} from "./lib/production-deployment.mjs";
import {
  productionTopologyDatabases,
  readAndAssertTopologySafety,
  topologyCellEnvironment,
  topologyFingerprints,
} from "./lib/production-topology-safety.mjs";
import { readProductionTopology } from "./lib/topology-deployment.mjs";
import { WranglerR2MigrationStore } from "./lib/wrangler-r2-migration-store.mjs";

const ledgerTable = "skillplane_schema_migrations";
const cutoverTable = "topology_cutover_state";
const journalTable = "workspace_migration_runs";
const fencesTable = "regional_workspace_migration_fences";
const rateLimitTable = "api_rate_limits";
const controlTables = new Set(GLOBAL_CONTROL_TABLES);
const regionalTables = new Set(REGIONAL_WORKSPACE_TABLES);
const baselineVersions = new Set(["0019", "0050"]);
const ordered = (values) => [...values].sort();
const quoted = quoteSnapshotIdentifier;
const publicTable = (table) => `public.${quoted(table)}`;
const raw = (value) => JSON.rawJSON(String(value));
const fromJson = (value) =>
  JSON.parse(value, (_, field, context) =>
    typeof field === "number" ? raw(context.source) : field,
  );
const canonical = (value) =>
  JSON.stringify(value, (_, field) =>
    field &&
    typeof field === "object" &&
    !Array.isArray(field) &&
    !JSON.isRawJSON(field)
      ? Object.fromEntries(ordered(Object.keys(field)).map((key) => [key, field[key]]))
      : field,
  );
const equal = (left, right) => canonical(left) === canonical(right);
const keyFor = (...fields) => canonical(fields);
const omit = (row, ...fields) =>
  Object.fromEntries(Object.entries(row).filter(([field]) => !fields.includes(field)));

function difference(table, columns) {
  return new Error(`TOPOLOGY_COMPARISON_DIFFERENCE:${table}.${columns.join(",")}`);
}

function check(condition, table, ...columns) {
  if (!condition) throw difference(table, columns);
}

function hashBag(fingerprint, table, rows) {
  return {
    count: rows.length,
    fingerprint: fingerprint([table, "rows"], JSON.stringify(ordered(rows))),
  };
}

function rowFingerprint(fingerprint, table, row) {
  return fingerprint([table, "row"], typeof row === "string" ? row : canonical(row));
}

function safeClock(value) {
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) return null;
  const microseconds = /\.(\d{1,6})(?:[+-][\d:]+|Z)$/u.exec(value)?.[1]?.padEnd(6, "0");
  return BigInt(millis) * 1000n + BigInt(microseconds?.slice(3) ?? 0);
}

function clockIn(value, first, last) {
  const instant = typeof value === "string" ? safeClock(value) : null;
  return instant !== null && instant >= first && instant <= last;
}

async function readTable(client, table) {
  try {
    const { rows } = await client.query(
      `SELECT to_jsonb(t)::text AS row_json FROM ${publicTable(table)} t`,
    );
    return rows.map(({ row_json }) => fromJson(row_json));
  } catch {
    throw difference(table, ["rows"]);
  }
}

async function hashTable(client, table, fingerprint) {
  const rows = [];
  try {
    for await (const { row_json } of readSnapshotRows(
      client,
      `SELECT to_jsonb(t)::text AS row_json FROM ${publicTable(table)} t`,
    ))
      rows.push(rowFingerprint(fingerprint, table, row_json));
  } catch {
    throw difference(table, ["rows"]);
  }
  return hashBag(fingerprint, table, rows);
}

function dynamicNamespace(columns) {
  return columns.includes("__ns") ? "__ns" : "namespace";
}

export async function checksumWorkspaceRows(
  client,
  table,
  namespace,
  workspaces,
  portionRows = checksumPortionRows,
) {
  const column = quoted(namespace);
  const sql = `SELECT t.${column} AS namespace, to_jsonb(t)::text AS value
                 FROM ${publicTable(table)} t`;
  // Use the same column ordering for the distinct groups and the streamed rows.
  // Matching once per group keeps journal lookups off the row read path.
  const workspaceByRank = new Map();
  for await (const { rank, position, matches } of readSnapshotRows(
    client,
    `WITH groups AS MATERIALIZED (
       SELECT row_number() OVER (ORDER BY t.${column}) AS rank,
              array_positions($1, t.${column}) AS positions
         FROM ${publicTable(table)} t GROUP BY t.${column}
     )
     SELECT rank, positions[1] AS position, cardinality(positions) AS matches FROM groups`,
    [workspaces],
  )) {
    check(matches <= 1, journalTable, "evidence", "checks");
    if (position !== null) workspaceByRank.set(rank, workspaces[position - 1]);
  }
  const fetchSize = await rowImageFetchSize(client, sql, [], portionRows, checksumPortionBytes);
  const digests = new Map();
  for await (const { rank, bytes } of readSnapshotRows(
    client,
    `SELECT dense_rank() OVER (ORDER BY namespace) AS rank, ${rowChecksumBytes} AS bytes
       FROM (${sql}) AS images ORDER BY namespace, value`,
    [],
    fetchSize,
  )) {
    const workspace = workspaceByRank.get(rank);
    if (workspace === undefined) continue;
    if (!digests.has(workspace)) digests.set(workspace, new RowChecksum());
    digests.get(workspace).add(bytes);
  }
  return new Map(Array.from(digests, ([workspace, digest]) => {
    const { count, checksum } = digest.finish();
    return [workspace, `${count}:${checksum}`];
  }));
}

// The copy assigns sequence values in source row order, separately for each
// workspace. Use that order to identify the same rows and links on both sides.
async function summarizeRemappedTables(client, inventory, keys, primary, fingerprint) {
  const mappings = new Map();
  // The copy orders rows using the source connection's normal display settings.
  if (keys.length && !primary)
    await client.query("SET LOCAL TIME ZONE DEFAULT; SET LOCAL DateStyle TO DEFAULT");
  for (const { table, column, rootTable, rootColumn, increment } of keys) {
    if (table !== rootTable || column !== rootColumn) continue;
    const namespace = quoted(dynamicNamespace(inventory[table]));
    const direction = BigInt(increment) > 0n ? "ASC" : "DESC";
    const sort = primary ? `t.${quoted(column)} ${direction}` : "to_jsonb(t)::text";
    const values = new Map();
    let workspace;
    let last;
    let ordinal;
    for await (const row of readSnapshotRows(
      client,
      `SELECT t.${namespace} AS workspace, t.${quoted(column)}::text AS value
         FROM ${publicTable(table)} t WHERE t.${quoted(column)} IS NOT NULL
         ORDER BY t.${namespace}, ${sort}`,
    )) {
      if (row.workspace !== workspace) {
        workspace = row.workspace;
        ordinal = 0;
        last = undefined;
      }
      if (primary && last !== undefined) {
        check(BigInt(row.value) - BigInt(last) === BigInt(increment), table, column);
      }
      last = row.value;
      values.set(keyFor(workspace, row.value), ++ordinal);
    }
    mappings.set(keyFor(table, column), values);
  }
  if (keys.length && !primary)
    await client.query("SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle TO 'ISO, YMD'");
  const summaries = {};
  for (const [table, columns] of Map.groupBy(keys, (key) => key.table)) {
    const namespace = dynamicNamespace(inventory[table]);
    const hashes = [];
    for await (const { row_json } of readSnapshotRows(
      client,
      `SELECT to_jsonb(t)::text AS row_json FROM ${publicTable(table)} t`,
    )) {
      const row = fromJson(row_json);
      for (const { column, rootTable, rootColumn } of columns) {
        if (row[column] === null) continue;
        const ordinal = mappings
          .get(keyFor(rootTable, rootColumn))
          .get(keyFor(row[namespace], row[column]?.rawJSON));
        check(ordinal !== undefined, table, column);
        row[column] = ordinal;
      }
      hashes.push(rowFingerprint(fingerprint, table, row));
    }
    summaries[table] = hashBag(fingerprint, table, hashes);
  }
  return summaries;
}

async function checkRemappedSequences(client, keys) {
  for (const { table, column, sequence, sequenceIncrement } of keys) {
    if (sequence === null) continue;
    const step = BigInt(sequenceIncrement);
    const extreme = step > 0n ? "max" : "min";
    const {
      rows: [row],
    } = await client.query(`
      SELECT last_value::text, is_called,
             (SELECT ${extreme}(${quoted(column)})::text FROM ${publicTable(table)}) AS extreme
        FROM ${sequence}
    `);
    if (row.extreme === null) continue;
    const next = BigInt(row.last_value) + (row.is_called ? step : 0n);
    check((next - BigInt(row.extreme)) * step > 0n, table, column, "sequence");
  }
}

function summarizeRows(fingerprint, table, rows) {
  return hashBag(
    fingerprint,
    table,
    rows.map((row) => rowFingerprint(fingerprint, table, row)),
  );
}

function empty(fingerprint, table) {
  return hashBag(fingerprint, table, []);
}

async function checkBundleObjects(
  client,
  objects,
  fingerprint,
  checkJournal = () => undefined,
) {
  const rows = [];
  const verified = new Map();
  try {
    for await (const version of readSnapshotRows(
      client,
      `
      SELECT id, workspace_id, skill_id, r2_object_key, content_digest, bundle_byte_size::text
        FROM public.skill_versions
    `,
    )) {
      const key = version.r2_object_key;
      if (!verified.has(key)) {
        const bytes = await objects.read(key);
        verified.set(key, {
          size: String(bytes.byteLength),
          digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        });
      }
      const actual = verified.get(key);
      check(
        actual.digest === version.content_digest &&
          actual.size === version.bundle_byte_size,
        "skill_versions",
        "content_digest",
        "bundle_byte_size",
      );
      checkJournal(
        version.workspace_id,
        version.r2_object_key,
        actual.digest.slice("sha256:".length),
      );
      rows.push(
        rowFingerprint(fingerprint, "version_bundles", { ...version, ...actual }),
      );
    }
  } catch (error) {
    if (error.message.startsWith(`TOPOLOGY_COMPARISON_DIFFERENCE:${journalTable}.`))
      throw error;
    throw difference("skill_versions", [
      "r2_object_key",
      "content_digest",
      "bundle_byte_size",
    ]);
  }
  return hashBag(fingerprint, "version_bundles", rows);
}

async function checkPublicBundles(client, objects) {
  for await (const row of readSnapshotRows(client, `
    SELECT v.workspace_id, v.skill_id, v.id, v.content_digest, v.bundle_byte_size::text
      FROM public.skills s
      JOIN public.skill_versions v ON (v.workspace_id, v.skill_id) = (s.workspace_id, s.id)
      JOIN public.skill_versions head ON (head.workspace_id, head.id) = (s.workspace_id, s.current_published_version_id)
     WHERE s.visibility = 'public' AND s.archived_at IS NULL AND v.status = 'published'
  `)) {
    const objectKey = globalPublishedBundleKey({
      workspaceId: row.workspace_id, skillId: row.skill_id, versionId: row.id, digest: row.content_digest,
    });
    try {
      const bytes = await objects.read(objectKey);
      check(String(bytes.byteLength) === row.bundle_byte_size &&
        `sha256:${sha256(bytes)}` === row.content_digest, "public_skill_projections", "object_key", "digest");
    } catch {
      throw difference("public_skill_projections", ["object_key", "digest"]);
    }
  }
}

async function checkVerificationGuards(client, migrations) {
  const sql = migrations.find(({ id }) => id.startsWith("0050_")).sql;
  const guards = [
    ["skill_verification_runs", "skill_verification_runs_protect", "skillplane_protect_verification_run", 27],
    ["skill_verification_claim_results", "skill_verification_results_protect", "skillplane_protect_verification_result", 31],
  ];
  for (const [table, trigger, handler, type] of guards) {
    const body = sql.split(`FUNCTION ${handler}() RETURNS trigger LANGUAGE plpgsql AS $$`)[1]?.split("$$")[0];
    const { rows } = await client.query(`
      SELECT t.tgenabled, t.tgtype, p.proname, p.prosrc,
             t.tgqual IS NULL AND t.tgattr::text = '' AND t.tgnargs = 0
               AND t.tgconstraint = 0 AND t.tgoldtable IS NULL AND t.tgnewtable IS NULL AS unconditional,
             n.nspname = 'public' AND l.lanname = 'plpgsql'
               AND NOT p.prosecdef AND p.proconfig IS NULL AS original_handler
        FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_catalog.pg_language l ON l.oid = p.prolang
       WHERE t.tgrelid = to_regclass($1) AND t.tgname = $2
    `, [`public.${table}`, trigger]);
    const [row] = rows;
    check(body !== undefined && ["O", "A"].includes(row?.tgenabled) && row.tgtype === type &&
      row.unconditional && row.original_handler && row.proname === handler && row.prosrc === body,
      table, trigger);
  }
}

async function staleReviews(client) {
  const { rows } = await client.query(`
    SELECT review.id, version.id AS version_id,
           format('Superseded by version %s (%s)', head.semantic_version, head.id) AS reason,
           encode(sha256(convert_to((to_jsonb(version) || '{"status":"rejected"}')::text, 'UTF8')), 'hex')
             AS version_fingerprint,
           encode(sha256(convert_to((to_jsonb(review) || '{"decision_detail":null}')::text, 'UTF8')), 'hex')
             AS review_fingerprint
      FROM public.amendment_reviews review
      JOIN public.skill_versions version ON (version.id, version.skill_id, version.workspace_id) =
        (review.proposed_version_id, review.skill_id, review.workspace_id)
      JOIN public.skills skill ON (skill.id, skill.workspace_id) = (review.skill_id, review.workspace_id)
      JOIN public.skill_versions base ON (base.id, base.skill_id, base.workspace_id) =
        (version.base_version_id, skill.id, skill.workspace_id)
      JOIN public.skill_versions head ON (head.id, head.skill_id, head.workspace_id) =
        (skill.current_published_version_id, skill.id, skill.workspace_id)
     WHERE review.status = 'pending' AND version.status = 'pending_review'
       AND base.status = 'published' AND base.published_at IS NOT NULL AND head.status = 'published'
       AND CASE WHEN base.semantic_version ~ '^[0-9]+[.][0-9]+[.][0-9]+$'
             THEN string_to_array(base.semantic_version, '.')::numeric[] END
         < CASE WHEN head.semantic_version ~ '^[0-9]+[.][0-9]+[.][0-9]+$'
             THEN string_to_array(head.semantic_version, '.')::numeric[] END
  `);
  return new Map(rows.map((row) => [row.id, row]));
}

function initialReview(row, stale) {
  if (!stale) return { ...row, decision_detail: null };
  return {
    ...row,
    status: "superseded",
    reviewed_at: "migration:0066",
    updated_at: "migration:0066",
    reviewed_by_actor_type: "system",
    reviewed_by_actor_id: "migration:0066",
    decision_reason: stale.reason,
    decision_detail: {
      outdatedBy0066: {
        updatedAt: row.updated_at,
        markedAt: "migration:0066",
        markedReason: stale.reason,
        decisionReason: row.decision_reason,
        detailWasNull: true,
        versionFingerprint: stale.version_fingerprint,
        reviewFingerprint: stale.review_fingerprint,
      },
    },
  };
}

function movedReview(row, applied) {
  const marked = row.decision_detail?.outdatedBy0066;
  check(
    safeClock(row.updated_at) === applied &&
      safeClock(row.reviewed_at) === applied &&
      safeClock(marked?.markedAt) === applied,
    "amendment_reviews",
    "updated_at",
    "reviewed_at",
    "decision_detail",
  );
  return {
    ...row,
    reviewed_at: "migration:0066",
    updated_at: "migration:0066",
    decision_detail: {
      ...row.decision_detail,
      outdatedBy0066: { ...marked, markedAt: "migration:0066" },
    },
  };
}

function placementAfter(before, workspace, region) {
  if (
    before &&
    (before.region_id !== "legacy" ||
      before.state !== "active" ||
      before.migration !== null ||
      before.moving_to_region_id !== null)
  ) {
    throw cannotCheck(
      "workspace_placements",
      "the source placement is already moving or moved",
    );
  }
  return {
    workspace_id: workspace.id,
    region_id: region,
    epoch: null,
    state: "active",
    destination_ref: null,
    moving_to_region_id: null,
    previous_region_id: "legacy",
    migration: null,
    cache_expires_at: null,
    created_at: before?.created_at ?? null,
    updated_at: null,
  };
}

function applyRouting(rows, workspaces, skills, versions, contexts, notes, baseline) {
  const result = new Map(
    rows.map((row) => [keyFor(row.resource_type, row.resource_id), row]),
  );
  for (const [resourceType, resources] of [
    ...(baseline === "0019" ? [["workspace", workspaces]] : []),
    ["skill", skills],
    ["skill_version", versions],
    ["context", contexts],
    ["context_note", notes],
  ]) {
    for (const resource of resources) {
      result.set(keyFor(resourceType, resource.id), {
        resource_type: resourceType,
        resource_id: resource.id,
        workspace_id:
          resourceType === "workspace" ? resource.id : resource.workspace_id,
        state: "active",
        updated_at: null,
      });
    }
  }
  return [...result.values()];
}

function expectedStats(original, workspaces, skills) {
  const result = new Map(
    original.map((row) => [
      row.id,
      { ...row, total_skills: row.total_skills ?? raw(0) },
    ]),
  );
  if (!result.has("global")) {
    result.set("global", {
      id: "global",
      agent_skill_uses: raw(0),
      total_skills: raw(0),
      updated_at: null,
    });
  }
  const active = Map.groupBy(
    skills.filter((row) => row.archived_at === null),
    (row) => row.workspace_id,
  );
  for (const workspace of workspaces) {
    result.set(workspace.id, {
      id: workspace.id,
      agent_skill_uses: result.get(workspace.id)?.agent_skill_uses ?? raw(0),
      total_skills: raw(active.get(workspace.id)?.length ?? 0),
      updated_at: null,
    });
  }
  return [...result.values()];
}

const iso = (date) => (date === null ? null : new Date(date).toISOString());
const pgMilliseconds = (date) =>
  date === null
    ? null
    : iso(date)
        .replace(/(?:\.000|(?<=\.\d{1,2})0+)Z$/u, "Z")
        .replace(/Z$/u, "+00:00");

function expectedPublication(workspaces, skills, versions, oldProjections, oldHeads) {
  const workspaceById = new Map(workspaces.map((row) => [row.id, row]));
  const skillById = new Map(skills.map((row) => [row.id, row]));
  const versionById = new Map(versions.map((row) => [row.id, row]));
  const heads = new Map(
    oldHeads.map((row) => [keyFor(row.workspace_id, row.skill_id), row]),
  );
  const projections = new Map(
    oldProjections.map((row) => [
      keyFor(row.workspace_id, row.skill_id, row.version_id),
      row,
    ]),
  );
  for (const v of versions) {
    const s = skillById.get(v.skill_id);
    if (
      v.status !== "published" ||
      s?.visibility !== "public" ||
      s.archived_at !== null ||
      !versionById.has(s.current_published_version_id)
    )
      continue;
    const headKey = keyFor(v.workspace_id, v.skill_id);
    if (BigInt(heads.get(headKey)?.projection_sequence.rawJSON ?? 0) > 0n) continue;
    heads.set(headKey, {
      workspace_id: v.workspace_id,
      skill_id: s.id,
      current_version_id: s.current_published_version_id,
      state: "published",
      projection_sequence: raw(0),
      updated_at: null,
    });
    const projectionKey = keyFor(v.workspace_id, v.skill_id, v.id);
    if (BigInt(projections.get(projectionKey)?.projection_sequence.rawJSON ?? 0) > 0n)
      continue;
    const objectKey = globalPublishedBundleKey({
      workspaceId: v.workspace_id,
      skillId: s.id,
      versionId: v.id,
      digest: v.content_digest,
    });
    projections.set(projectionKey, {
      workspace_id: v.workspace_id,
      workspace_slug: workspaceById.get(v.workspace_id).slug,
      skill_id: s.id,
      skill_slug: s.slug,
      version_id: v.id,
      semantic_version: v.semantic_version,
      digest: v.content_digest,
      object_key: objectKey,
      projection_sequence: raw(0),
      search_text: s.published_search_text ?? "",
      state: "published",
      published_at: pgMilliseconds(v.published_at),
      unpublished_at: null,
      updated_at: null,
      document: {
        skill: {
          id: s.id,
          workspaceId: s.workspace_id,
          slug: s.slug,
          name: s.name,
          description: s.description,
          tags: s.tags,
          visibility: "public",
          currentPublishedVersionId: s.current_published_version_id,
          currentSemanticVersion: versionById.get(s.current_published_version_id)
            .semantic_version,
          archivedAt: null,
          createdAt: iso(s.created_at),
          updatedAt: iso(s.updated_at),
        },
        version: {
          id: v.id,
          workspaceId: v.workspace_id,
          skillId: v.skill_id,
          revision: v.revision,
          semanticVersion: v.semantic_version,
          status: "published",
          baseVersionId: v.base_version_id,
          proposedBump: v.proposed_bump,
          source: v.source,
          digest: v.content_digest,
          objectKey: v.r2_object_key,
          byteSize: v.bundle_byte_size,
          manifest: v.manifest,
          learningMetadata: v.learning_metadata,
          amendmentOperations: v.amendment_operations,
          callerDeclaration: v.caller_declaration,
          policyDecision: v.policy_decision,
          changeSummary: v.change_summary,
          createdByActorType: v.created_by_actor_type,
          createdByActorId: v.created_by_actor_id,
          createdByAgent: v.created_by_agent,
          createdByModel: v.created_by_model,
          createdForUserId: v.created_for_user_id,
          publishedAt: iso(v.published_at),
          createdAt: iso(v.created_at),
        },
      },
    });
  }
  return {
    public_skill_projections: [...projections.values()],
    public_skill_projection_heads: [...heads.values()],
  };
}

function expectedInventory(before) {
  const inventory = { ...before };
  for (const [table, columns] of Object.entries(addedTableColumns)) {
    if (!Object.hasOwn(inventory, table)) inventory[table] = columns.split(" ");
  }
  for (const [table, fields] of Object.entries(addedColumns)) {
    if (Object.hasOwn(before, table)) {
      inventory[table] = ordered(
        new Set([...inventory[table], ...Object.keys(fields)]),
      );
    }
  }
  inventory.public_stats_counters = ordered(
    new Set([...inventory.public_stats_counters, "total_skills"]),
  );
  inventory[cutoverTable] = ordered(
    new Set([
      ...inventory[cutoverTable],
      ...addedTableColumns[cutoverTable].split(" "),
    ]),
  );
  return inventory;
}

function checkInventory(expected, actual) {
  for (const table of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (!Object.hasOwn(expected, table) || !Object.hasOwn(actual, table)) {
      throw difference(table, ["table"]);
    }
    if (!equal(expected[table], actual[table])) {
      const differing = [...new Set([...expected[table], ...actual[table]])].filter(
        (column) => expected[table].includes(column) !== actual[table].includes(column),
      );
      throw difference(table, differing);
    }
  }
}

const ledgerQuery = (client) =>
  client.query(`
  SELECT id, sha256, execution_ms, to_jsonb(applied_at) #>> '{}' AS applied_at,
         to_jsonb(ledger)::text AS row_json
    FROM public.skillplane_schema_migrations ledger ORDER BY id
`);

function recordOldLedger(rows, migrations, fingerprint) {
  const last = rows.at(-1)?.id.slice(0, 4);
  check(baselineVersions.has(last), ledgerTable, "id");
  const expected = migrations.filter(({ id }) => id.slice(0, 4) <= last);
  check(rows.length === expected.length, ledgerTable, "id");
  for (const [index, migration] of expected.entries()) {
    const row = rows[index];
    check(
      row.id === migration.id &&
        migrationHashMatches(row.id, row.sha256, migration.sha256),
      ledgerTable,
      "id",
      "sha256",
    );
  }
  return {
    last,
    digest: hashBag(
      fingerprint,
      ledgerTable,
      rows.map((row) => rowFingerprint(fingerprint, ledgerTable, row.row_json)),
    ),
  };
}

function checkLedger(rows, migrations, fingerprint, old, beforeCutover, end) {
  const byRole = old
    ? migrations
    : migrations.filter(({ roles }) => roles.includes("regional"));
  check(rows.length === byRole.length, ledgerTable, "id");
  const original = [];
  for (const [index, migration] of byRole.entries()) {
    const row = rows[index];
    check(
      row.id === migration.id &&
        migrationHashMatches(row.id, row.sha256, migration.sha256),
      ledgerTable,
      "id",
      "sha256",
    );
    if (old && row.id.slice(0, 4) <= old.last) {
      original.push(rowFingerprint(fingerprint, ledgerTable, row.row_json));
    } else {
      const applied = safeClock(row.applied_at);
      check(
        row.sha256 === migration.sha256 &&
          Number.isInteger(row.execution_ms) &&
          row.execution_ms >= 0 &&
          applied !== null &&
          applied <= end &&
          (!old ||
            applied <= beforeCutover ||
            (migration.roles.length === 1 && migration.roles[0] === "control")),
        ledgerTable,
        "sha256",
        "applied_at",
        "execution_ms",
      );
    }
  }
  if (old)
    check(
      equal(old.digest, hashBag(fingerprint, ledgerTable, original)),
      ledgerTable,
      "rows",
    );
}

function selection(fingerprint, table, row, column) {
  return fingerprint([table, "changed"], canonical(omit(row, column)));
}

function maskTimes(fingerprint, table, rows, flags, timeInMove) {
  const column = oauthCutoverColumns[table] ?? "updated_at";
  const chosen = new Set(flags);
  let oneTimestamp;
  return rows.map((row) => {
    if (!chosen.has(selection(fingerprint, table, row, column))) return row;
    check(timeInMove(row[column]), table, column);
    if (Object.hasOwn(oauthCutoverColumns, table)) {
      oneTimestamp ??= row[column];
      check(row[column] === oneTimestamp, table, column);
    }
    const updated = { ...row, [column]: null };
    if (table === "public_skill_projections" && row.published_at === row.updated_at) {
      updated.published_at = null;
    }
    return updated;
  });
}

async function readIdentity(client) {
  const {
    rows: [row],
  } = await client.query(`
    SELECT oid::text, current_database() AS name
      FROM pg_catalog.pg_database WHERE datname = current_database()
  `);
  return row;
}

export async function captureTopologyBefore(options, key) {
  const { databases, regionIds, sourceCommit, objects } = options;
  const fingerprint = (scope, value) => comparisonFingerprint(key, scope, value);
  const migrations = await loadMigrations();
  assertAuditedMigrations(migrations);
  return readDatabaseSnapshot(databases.control, {}, async (client, tables) => {
    const columns = await readSnapshotColumns(client);
    const before = await ledgerQuery(client);
    const oldLedger = recordOldLedger(before.rows, migrations, fingerprint);
    const read = (table) => (tables.has(table) ? readTable(client, table) : []);
    const [previousCutover] = await read(cutoverTable);
    if (previousCutover && previousCutover.state !== "inactive") {
      throw cannotCheck(cutoverTable, "the source has already started the move");
    }
    if ((await read(journalTable)).length > 0) {
      throw cannotCheck(journalTable, "the source already has migration runs");
    }
    const dynamic = ordered(
      Object.keys(columns).filter(
        (table) =>
          !controlTables.has(table) &&
          !regionalTables.has(table) &&
          table !== ledgerTable &&
          (columns[table].includes("__ns") ||
            (table.startsWith("__datafn_") && columns[table].includes("namespace"))),
      ),
    );
    for (const table of tables) {
      check(
        controlTables.has(table) ||
          regionalTables.has(table) ||
          table === ledgerTable ||
          dynamic.includes(table),
        table,
        "table",
      );
    }
    const remapKeys = await readDynamicMigrationKeys(client, dynamic);
    const remapped = await summarizeRemappedTables(
      client,
      columns,
      remapKeys,
      false,
      fingerprint,
    );
    const inventory = expectedInventory(columns);
    const [targetRegion] = regionIds;
    const workspaces = await read("workspaces");
    const skills = await read("skills");
    const versions = await read("skill_versions");
    const contexts = await read("skill_contexts");
    const notes = await read("context_notes");
    const stale = await staleReviews(client);
    const rejected = new Set([...stale.values()].map((row) => row.version_id));
    const oldPlacements = new Map(
      (await read("workspace_placements")).map((row) => [row.workspace_id, row]),
    );
    const places = workspaces.map((row) =>
      placementAfter(oldPlacements.get(row.id), row, targetRegion),
    );
    const placeEpochs = places.map((row) => ({
      workspace_id: row.workspace_id,
      source_epoch: raw(0),
    }));
    const extraRegions = (await read("workspace_regions"))
      .filter((row) => !regionIds.includes(row.region_id))
      .map((row) => row.region_id);
    const expectedRegions = ordered(
      new Set([...extraRegions, "legacy", ...regionIds]),
    ).map((region) => ({
      region_id: region,
      enabled: regionIds.includes(region),
      updated_at: null,
    }));
    const special = {
      ...expectedPublication(
        workspaces,
        skills,
        versions,
        await read("public_skill_projections"),
        await read("public_skill_projection_heads"),
      ),
      skills: skills.map((row) => ({ ...row, kind: "skill" })),
      skill_versions: versions.map((row) =>
        rejected.has(row.id) ? { ...row, status: "rejected" } : row,
      ),
      amendment_reviews: (await read("amendment_reviews")).map((row) =>
        initialReview(row, stale.get(row.id)),
      ),
      workspace_regions: expectedRegions,
      workspace_placements: places,
      regional_workspace_migration_fences: placeEpochs,
      resource_routing_directory: applyRouting(
        await read("resource_routing_directory"),
        workspaces,
        skills,
        versions,
        contexts,
        notes,
        oldLedger.last,
      ),
      public_stats_counters: expectedStats(
        await read("public_stats_counters"),
        workspaces,
        skills,
      ),
    };
    const flags = {};
    const comparison = {};
    for (const [table, column] of Object.entries(oauthCutoverColumns)) {
      flags[table] = [];
      special[table] = (await read(table)).map((row) => {
        if (row[column] != null) return row;
        flags[table].push(selection(fingerprint, table, row, column));
        return { ...row, [column]: null };
      });
    }
    for (const table of [
      "workspace_regions",
      "resource_routing_directory",
      "public_stats_counters",
      "public_skill_projections",
      "public_skill_projection_heads",
    ]) {
      flags[table] = special[table]
        .filter((row) => row.updated_at === null)
        .map((row) => selection(fingerprint, table, row, "updated_at"));
    }
    const skip = new Set([ledgerTable, cutoverTable, journalTable, "sf_kv"]);
    for (const table of Object.keys(inventory)) {
      if (skip.has(table)) continue;
      if (Object.hasOwn(remapped, table)) {
        comparison[table] = remapped[table];
      } else if (Object.hasOwn(special, table)) {
        comparison[table] = summarizeRows(fingerprint, table, special[table]);
      } else if (Object.hasOwn(addedColumns, table) && tables.has(table)) {
        comparison[table] = summarizeRows(
          fingerprint,
          table,
          (await read(table)).map((row) => ({ ...row, ...addedColumns[table] })),
        );
      } else {
        comparison[table] = tables.has(table)
          ? await hashTable(client, table, fingerprint)
          : empty(fingerprint, table);
      }
    }
    const windows = (
      await readRateLimitWindows(client, (row) =>
        rowFingerprint(fingerprint, "sf_kv", row),
      )
    ).map((row) => omit(row, "expiresUs"));
    const bundles = await checkBundleObjects(client, objects.source, fingerprint);
    return {
      sourceCommit,
      databaseTag: fingerprint("database", canonical(await readIdentity(client))),
      destinationTag: fingerprint(
        "destinations",
        canonical(topologyFingerprints(databases)),
      ),
      bucketTag: fingerprint("buckets", canonical(options.buckets ?? {})),
      inventory,
      comparison,
      dynamic,
      remapKeys,
      windows,
      bundles,
      oldLedger,
      flags,
      createdPlacements: places
        .filter((row) => row.created_at === null)
        .map((row) => fingerprint("workspace", row.workspace_id)),
      startingEpochs: places.map((row) =>
        fingerprint(
          "placement-epoch",
          keyFor(
            row.workspace_id,
            oldPlacements.get(row.workspace_id)?.epoch?.rawJSON ?? "1",
          ),
        ),
      ),
      staleReviews: [...stale.keys()].map((id) => fingerprint("review", id)),
    };
  });
}

async function captureRegional(
  options,
  database,
  state,
  fingerprint,
  primary,
  timing,
  migrations,
) {
  return readDatabaseSnapshot(database, {}, async (client) => {
    const allowed = Object.fromEntries(
      Object.entries(state.inventory).filter(
        ([table]) =>
          table === ledgerTable ||
          regionalTables.has(table) ||
          (primary && state.dynamic.includes(table)),
      ),
    );
    checkInventory(allowed, await readSnapshotColumns(client));
    await checkVerificationGuards(client, migrations);
    let remapped = {};
    if (primary) {
      const keys = await readDynamicMigrationKeys(client, state.dynamic);
      check(equal(keys, state.remapKeys), "DataFn", "sequence-backed keys");
      remapped = await summarizeRemappedTables(
        client,
        allowed,
        keys,
        true,
        fingerprint,
      );
      await checkRemappedSequences(client, keys);
    }
    const ledger = (await ledgerQuery(client)).rows;
    checkLedger(ledger, migrations, fingerprint, null, timing.start, timing.end);
    const result = {};
    const stale = new Set(state.staleReviews);
    for (const [table, columns] of Object.entries(allowed)) {
      if (table === ledgerTable) continue;
      let observed;
      if (Object.hasOwn(remapped, table)) {
        observed = remapped[table];
      } else if (primary && table === fencesTable) {
        const rows = await readTable(client, table);
        for (const row of rows) {
          const run = timing.runs.get(row.workspace_id);
          check(
            run &&
              clockIn(row.fenced_at, timing.start, timing.end) &&
              BigInt(row.active_epoch.rawJSON) >= BigInt(run.source_epoch) + 2n &&
              BigInt(row.active_epoch.rawJSON) < BigInt(run.final_epoch),
            table,
            "fenced_at",
            "active_epoch",
          );
        }
        observed = summarizeRows(
          fingerprint,
          table,
          rows.map((row) => omit(row, "fenced_at", "active_epoch")),
        );
      } else if (primary && table === "amendment_reviews") {
        const rows = await readTable(client, table);
        observed = summarizeRows(
          fingerprint,
          table,
          rows.map((row) =>
            stale.has(fingerprint("review", row.id))
              ? movedReview(row, timing.outdatedApplied)
              : row,
          ),
        );
      } else if (primary && (table === "skill_versions" || table === "skills")) {
        observed = summarizeRows(fingerprint, table, await readTable(client, table));
      } else {
        observed = await hashTable(client, table, fingerprint);
      }
      check(
        equal(observed, primary ? state.comparison[table] : empty(fingerprint, table)),
        table,
        ...columns,
      );
      result[table] = observed;
    }
    if (primary) {
      const pendingChecks = new Map(
        [...timing.runs].map(([workspace, run]) => [
          workspace,
          new Map(run.evidence.checks.map(({ name, target }) => [name, target])),
        ]),
      );
      const observedChecks = new Map();
      const verifyCheck = (workspace, name, value) => {
        const key = keyFor(workspace, name);
        const expected =
          observedChecks.get(key) ?? pendingChecks.get(workspace)?.get(name);
        check(expected === value, journalTable, "evidence", "checks");
        observedChecks.set(key, value);
        pendingChecks.get(workspace).delete(name);
      };
      await client.query("SET LOCAL TIME ZONE DEFAULT; SET LOCAL DateStyle TO DEFAULT");
      const workspaces = [...timing.runs.keys()];
      for (const [table, columns] of Object.entries(allowed)) {
        if (table === ledgerTable || table === fencesTable) continue;
        // readDatabaseSnapshot retains one REPEATABLE READ view across all fetches.
        const byWorkspace = await checksumWorkspaceRows(
          client,
          table,
          state.dynamic.includes(table) ? dynamicNamespace(columns) : "workspace_id",
          workspaces,
        );
        for (const workspace of workspaces) {
          verifyCheck(
            workspace,
            `database:v2:${table}`,
            byWorkspace.get(workspace) ?? "0:d41d8cd98f00b204e9800998ecf8427e",
          );
        }
      }
      await client.query(
        "SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle TO 'ISO, YMD'",
      );
      const bundles = await checkBundleObjects(
        client,
        options.objects.regional,
        fingerprint,
        (workspace, key, digest) => verifyCheck(workspace, `bundle:${key}`, digest),
      );
      for (const remaining of pendingChecks.values())
        check(!remaining.size, journalTable, "evidence", "checks");
      check(
        equal(state.bundles, bundles),
        "skill_versions",
        "r2_object_key",
        "content_digest",
        "bundle_byte_size",
      );
      result.version_bundles = bundles;
      await checkPublicBundles(client, options.objects.public);
    }
    return result;
  });
}

function verifyRun(run, placement) {
  const evidence = run.evidence;
  const started = safeClock(evidence?.startedAt);
  const completed = safeClock(evidence?.completedAt);
  const fields = [
    "workspaceId",
    "sourceRegionId",
    "targetRegionId",
    "sourceEpoch",
    "finalEpoch",
    "rollbackTested",
    "checks",
    "startedAt",
    "completedAt",
  ];
  if (
    !evidence ||
    Object.keys(evidence).length !== fields.length ||
    !fields.every((field) => Object.hasOwn(evidence, field)) ||
    evidence.workspaceId !== run.workspace_id ||
    evidence.sourceRegionId !== "legacy" ||
    evidence.targetRegionId !== placement.region_id ||
    evidence.sourceEpoch?.rawJSON !== run.source_epoch ||
    evidence.finalEpoch?.rawJSON !== run.final_epoch ||
    evidence.rollbackTested !== true ||
    !Array.isArray(evidence.checks) ||
    started === null ||
    completed === null ||
    started > completed
  )
    return false;
  return (
    evidence.checks.length > 0 &&
    new Set(evidence.checks.map((entry) => entry?.name)).size ===
      evidence.checks.length &&
    evidence.checks.every(
      (entry) =>
        entry &&
        Object.keys(entry).length === 4 &&
        entry.matched === true &&
        typeof entry.source === "string" &&
        entry.source === entry.target &&
        typeof entry.name === "string" &&
        (entry.name.startsWith("database:v2:")
          ? /^\d+:[a-f0-9]{32}$/u.test(entry.source)
          : entry.name.startsWith("bundle:") && /^[a-f0-9]{64}$/u.test(entry.source)),
    )
  );
}

export async function compareTopologyAfter(options, key, state) {
  const { databases, regionIds, sourceCommit } = options;
  const fingerprint = (scope, value) => comparisonFingerprint(key, scope, value);
  const migrations = await loadMigrations();
  assertAuditedMigrations(migrations);
  if (
    state.sourceCommit !== sourceCommit ||
    state.bucketTag !== fingerprint("buckets", canonical(options.buckets ?? {})) ||
    state.destinationTag !==
      fingerprint("destinations", canonical(topologyFingerprints(databases)))
  ) {
    throw new Error("TOPOLOGY_COMPARISON_OTHER_MOVE");
  }
  const control = await readDatabaseSnapshot(databases.control, {}, async (client) => {
    check(
      state.databaseTag ===
        fingerprint("database", canonical(await readIdentity(client))),
      cutoverTable,
      "id",
    );
    const move = await readTopologyMove(client);
    if (
      move?.state !== "complete" ||
      move.removedAt ||
      move.sourceCommit !== sourceCommit
    ) {
      throw cannotCheck(
        cutoverTable,
        "the move is not complete at this revision with its old tables kept",
      );
    }
    const [cutover] = await readTable(client, cutoverTable);
    const [region] = regionIds;
    const expectedKept = ordered(
      Object.keys(state.inventory).filter(
        (table) => regionalTables.has(table) || state.dynamic.includes(table),
      ),
    );
    check(
      equal(move.keptTables, expectedKept) &&
        cutover.target_region_id === region &&
        cutover.kept_tables_comparison === null &&
        cutover.kept_tables_removed_at === null,
      cutoverTable,
      "target_region_id",
      "kept_tables",
      "kept_tables_removed_at",
      "kept_tables_comparison",
    );
    try {
      await assertOnlyKeptRegionalTables(client, move);
    } catch {
      throw difference(cutoverTable, ["kept_tables"]);
    }
    const ledger = (await ledgerQuery(client)).rows;
    const start = safeClock(cutover.started_at);
    const end = safeClock(cutover.updated_at);
    const lower = safeClock(
      ledger.find((row) => row.id === atomicRateLimitMigration)?.applied_at,
    );
    const oauthApplied = safeClock(
      ledger.find((row) => row.id.startsWith("0063_"))?.applied_at,
    );
    check(
      start !== null &&
        end !== null &&
        lower !== null &&
        lower <= start &&
        start <= end &&
        safeClock(cutover.completed_at) === end - (end % 1000n),
      cutoverTable,
      "started_at",
      "completed_at",
      "updated_at",
    );
    checkLedger(ledger, migrations, fingerprint, state.oldLedger, start, end);
    checkInventory(state.inventory, await readSnapshotColumns(client));

    const timeInMove = (value) => clockIn(value, start, end);
    const schemaStart = safeClock(ledger.find((row) => row.id.slice(0, 4) > state.oldLedger.last)?.applied_at);
    const withinSchemaMove = (value) => clockIn(value, schemaStart, end);
    const observedAt = safeClock(
      (await client.query("SELECT to_jsonb(clock_timestamp()) #>> '{}' AS observed_at"))
        .rows[0].observed_at,
    );
    const newlyPlaced = new Set(state.createdPlacements);
    const placements = await readTable(client, "workspace_placements");
    const normalizedPlacements = placements.map((row) => {
      check(timeInMove(row.updated_at), "workspace_placements", "updated_at");
      const created = newlyPlaced.has(fingerprint("workspace", row.workspace_id));
      if (created) {
        const firstSchemaTime = safeClock(
          ledger.find((entry) => entry.id.startsWith("0020_")).applied_at,
        );
        check(
          clockIn(row.created_at, firstSchemaTime, end),
          "workspace_placements",
          "created_at",
        );
      }
      return {
        ...row,
        epoch: null,
        updated_at: null,
        ...(created ? { created_at: null } : {}),
      };
    });
    const runs = (await readTable(client, journalTable)).map((row) => ({
      ...row,
      source_epoch: row.source_epoch.rawJSON,
      final_epoch: row.final_epoch?.rawJSON ?? null,
      recovery_fence: row.recovery_fence.rawJSON,
    }));
    const initialEpochs = new Set(state.startingEpochs);
    assertWorkspaceMigrationRuns(
      runs,
      placements.map((row) => ({ ...row, epoch: row.epoch.rawJSON })),
      timeInMove,
      (run, placement, drill) =>
        verifyRun(run, placement) &&
        initialEpochs.has(
          fingerprint("placement-epoch", keyFor(run.workspace_id, drill.source_epoch)),
        ),
    );
    const normalizedRates = new Set(Object.keys(oauthCutoverColumns));
    const actual = {};
    for (const table of controlTables) {
      if (table === cutoverTable || table === journalTable || table === "sf_kv")
        continue;
      let observed;
      if (table === "workspace_placements") {
        observed = summarizeRows(fingerprint, table, normalizedPlacements);
      } else if (Object.hasOwn(state.flags, table)) {
        const rows = await readTable(client, table);
        const validTime =
          table === "workspace_regions"
            ? (value) => clockIn(value, end, observedAt)
            : normalizedRates.has(table)
              ? (value) => clockIn(value, oauthApplied, start)
              : withinSchemaMove;
        observed = summarizeRows(
          fingerprint,
          table,
          maskTimes(fingerprint, table, rows, state.flags[table], validTime),
        );
      } else if (
        (Object.hasOwn(addedColumns, table) &&
          table !== "public_skill_version_lifecycle") ||
        (table === "public_skill_version_lifecycle" && state.oldLedger.last === "0050")
      ) {
        observed = summarizeRows(fingerprint, table, await readTable(client, table));
      } else {
        observed = await hashTable(client, table, fingerprint);
      }
      check(
        equal(observed, state.comparison[table]),
        table,
        ...(oauthCutoverColumns[table]
          ? [oauthCutoverColumns[table]]
          : state.inventory[table]),
      );
      actual[table] = observed;
    }
    // The source window rows have just been checked against the before snapshot.
    const windows = await readRateLimitWindows(client, (row) =>
      rowFingerprint(fingerprint, "sf_kv", row),
    );
    check(
      equal(
        state.windows.map((window) => window.fingerprint),
        windows.map((window) => window.fingerprint),
      ),
      rateLimitTable,
      "expires_at",
    );
    const { rows: observedRates } = await client.query(
      "SELECT to_jsonb(t)::text AS row_json FROM public.sf_kv t",
    );
    const rateHashes = observedRates.map(({ row_json }) =>
      rowFingerprint(fingerprint, "sf_kv", row_json),
    );
    assertRateLimitBackfill(windows, rateHashes, lower, lower);
    actual.sf_kv = hashBag(fingerprint, "sf_kv", rateHashes);
    actual[journalTable] = summarizeRows(fingerprint, journalTable, runs);
    actual[cutoverTable] = summarizeRows(fingerprint, cutoverTable, [cutover]);
    const outdatedApplied = safeClock(
      ledger.find((row) => row.id.startsWith("0066_")).applied_at,
    );
    return {
      move,
      timing: {
        start,
        end,
        outdatedApplied,
        runs: new Map(
          runs
            .filter((row) => row.phase === "complete")
            .map((row) => [row.workspace_id, row]),
        ),
      },
      actual,
    };
  });

  const cells = {};
  for (const [index, region] of regionIds.entries()) {
    cells[region] = await captureRegional(
      options,
      databases.cells[region],
      state,
      fingerprint,
      index === 0,
      control.timing,
      migrations,
    );
  }
  const result = {
    schemaVersion: 1,
    kind: "skillplane-topology-comparison",
    result: "pass",
    differences: 0,
    comparedAt: new Date().toISOString(),
    sourceCommit,
    cutover: { id: "legacy-to-cells", completedAt: control.move.completedAt },
    databaseFingerprints: control.move.databaseFingerprints,
    before: { sha256: options.beforeSha256 },
    after: { sha256: sha256(canonical({ control: control.actual, cells })) },
  };
  assertComparisonMatchesMove(result, control.move, topologyFingerprints(databases));
  return result;
}

export async function runTopologyComparison(command, values, options) {
  if (command === "before") {
    const run = await writeTopologyBefore(values.output, values.key, (key) =>
      captureTopologyBefore(options, key),
    );
    return { run };
  }
  if (command !== "compare") throw new Error("TOPOLOGY_COMPARISON_INVALID:command");
  const {
    key,
    data,
    sha256: beforeSha256,
  } = await readTopologyBefore(values.before, values.key, values.run);
  const result = await compareTopologyAfter({ ...options, beforeSha256 }, key, data);
  await writePrivateComparisonFile(values.output, JSON.stringify(result));
  return result;
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      before: { type: "string" },
      key: { type: "string" },
      output: { type: "string" },
      run: { type: "string" },
    },
    allowPositionals: true,
  });
  const [command] = positionals;
  if (
    positionals.length !== 1 ||
    !["before", "compare"].includes(command) ||
    !values.output ||
    !values.key ||
    (command === "compare" && (!values.before || !values.run))
  ) {
    throw new Error("TOPOLOGY_COMPARISON_INVALID:arguments");
  }
  const manifest = await readProductionTopology();
  const regionIds = manifest.cells.map(({ regionId }) => regionId);
  const sourceRevision = requireCleanSourceRevision();
  const databases = productionTopologyDatabases(manifest);
  const buckets = {
    accountId: requireEnvironment("CLOUDFLARE_ACCOUNT_ID"),
    legacy: process.env.SKILLPLANE_LEGACY_BUCKET ?? productionBucket,
    public: process.env.SKILLPLANE_PUBLIC_BUCKET ?? "skillplane-public-bundles",
    cells: Object.fromEntries(regionIds.map((region) => [
      region, requireEnvironment(topologyCellEnvironment(region, "BUCKET")),
    ])),
  };
  const names = [buckets.legacy, buckets.public, ...Object.values(buckets.cells)];
  check(new Set(names).size === names.length, "buckets", "identity");
  if (command === "compare") {
    await readAndAssertTopologySafety({ databases, manifest, buckets, sourceRevision });
  }
  const result = await runTopologyComparison(command, values, {
    sourceCommit: sourceRevision.commit, databases, regionIds, buckets,
    objects: {
      source: new WranglerR2MigrationStore(buckets.legacy),
      regional: new WranglerR2MigrationStore(buckets.cells[regionIds[0]]),
      public: new WranglerR2MigrationStore(buckets.public),
    },
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (isMain(import.meta.url)) {
  main().catch((error) => {
    const message = /^(TOPOLOGY_COMPARISON_|Cannot be checked \()/u.test(error.message)
      ? error.message
      : "TOPOLOGY_COMPARISON_COULD_NOT_FINISH";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
