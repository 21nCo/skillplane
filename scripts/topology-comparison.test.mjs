import assert from "node:assert/strict";
import { it } from "node:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { loadMigrations } from "../packages/db/dist/src/migrate.js";
import {
  assertComparisonMatchesMove,
  comparisonFingerprint,
  parseTopologyComparison,
  readTopologyBefore,
  writeTopologyBefore,
} from "./lib/topology-comparison.mjs";
import { assertAuditedMigrations, assertWorkspaceMigrationRuns } from "./lib/topology-intended-changes.mjs";

const digest = (character) => character.repeat(64);
const comparison = {
  schemaVersion: 1,
  kind: "skillplane-topology-comparison",
  result: "pass",
  differences: 0,
  comparedAt: "2026-12-30T01:00:00.000Z",
  sourceCommit: "a".repeat(40),
  cutover: { id: "legacy-to-cells", completedAt: "2026-12-30T00:00:00.000Z" },
  databaseFingerprints: { control: digest("1"), cells: { "in-south": digest("2") } },
  before: { sha256: digest("3") },
  after: { sha256: digest("4") },
};
const move = {
  sourceCommit: comparison.sourceCommit,
  completedAt: comparison.cutover.completedAt,
  databaseFingerprints: comparison.databaseFingerprints,
};

it("accepts only the documented comparison format", () => {
  assert.deepEqual(parseTopologyComparison(JSON.stringify(comparison)), comparison);
  for (const field of Object.keys(comparison)) {
    const incomplete = Object.fromEntries(
      Object.entries(comparison).filter(([name]) => name !== field),
    );
    assert.throws(
      () => parseTopologyComparison(JSON.stringify(incomplete)),
      new RegExp(`TOPOLOGY_COMPARISON_INVALID:result-file\\.${field}$`, "u"),
    );
  }
  for (const [changes, expected] of [
    [{ kind: "other" }, /INVALID:kind/u],
    [{ differences: "0" }, /NOT_PASSED/u],
    [{ comparedAt: "2026-12-30T01:00:00+00:00" }, /INVALID:comparedAt/u],
    [{ sourceCommit: "abc" }, /INVALID:sourceCommit/u],
    [{ cutover: null }, /INVALID:cutover/u],
    [
      { cutover: { ...comparison.cutover, completedAt: "yesterday" } },
      /INVALID:cutover\.completedAt/u,
    ],
    [
      { databaseFingerprints: { control: digest("1"), cells: [] } },
      /INVALID:databaseFingerprints\.cells/u,
    ],
    [
      { databaseFingerprints: { control: "host", cells: {} } },
      /INVALID:databaseFingerprints/u,
    ],
    [{ before: { sha256: "short" } }, /INVALID:before\.sha256/u],
    [{ after: { sha256: digest("4"), rows: 1 } }, /INVALID:after\.unknown-field/u],
  ]) {
    assert.throws(
      () => parseTopologyComparison(JSON.stringify({ ...comparison, ...changes })),
      expected,
    );
  }
  assert.throws(() => parseTopologyComparison("{"), /INVALID:json/u);
  // Laid out differently it is the same file.
  assert.deepEqual(
    parseTopologyComparison(`${JSON.stringify(comparison, null, 2)}\n`),
    comparison,
  );
  // A failed result must not hide behind a repeated key or a rounded number.
  const text = JSON.stringify(comparison);
  for (const [from, to] of [
    ['"result":"pass"', '"result":"fail","result":"pass"'],
    ['"id":"legacy-to-cells"', '"id":"other","id":"legacy-to-cells"'],
    ['"differences":0', '"differences":1e-400'],
    ['"differences":0', '"differences":-0'],
  ]) {
    assert.ok(text.includes(from));
    assert.throws(
      () => parseTopologyComparison(text.replace(from, to)),
      /INVALID:ambiguous-json/u,
    );
  }
  assert.throws(() => parseTopologyComparison("[]"), /INVALID:result-file/u);
});

it("binds the comparison to the recorded databases, also after a cell was added", () => {
  const grown = {
    control: digest("1"),
    cells: { "in-south": digest("2"), "eu-west": digest("5") },
  };
  assertComparisonMatchesMove(comparison, move, move.databaseFingerprints);
  assertComparisonMatchesMove(comparison, move, grown);
  assert.throws(
    () =>
      assertComparisonMatchesMove(
        { ...comparison, databaseFingerprints: grown },
        move,
        grown,
      ),
    /OTHER_MOVE:databaseFingerprints/u,
  );
  assert.throws(
    () =>
      assertComparisonMatchesMove(comparison, move, {
        control: digest("1"),
        cells: {},
      }),
    /TOPOLOGY_MOVE_DATABASES_CHANGED/u,
  );
});

it("audits all release migrations and refuses an unlisted migration", async () => {
  const migrations = await loadMigrations();
  assert.doesNotThrow(() => assertAuditedMigrations(migrations));
  assert.throws(() => assertAuditedMigrations([...migrations, {
    id: "0069_test_added_table.sql", sql: "CREATE TABLE test_added (id text)",
    sha256: digest("0"), roles: ["control"],
  }]), /MIGRATIONS_NOT_AUDITED/u);
});

it("authenticates complete private state for the requested run and version", async () => {
  const directory = await mkdtemp(join(tmpdir(), "skillplane-comparison-test-"));
  const state = join(directory, "before");
  const key = join(directory, "key");
  try {
    const run = await writeTopologyBefore(state, key, async () => ({ rowCount: 3 }));
    const contents = await readFile(state, "utf8");
    assert.equal((await stat(state)).mode & 0o777, 0o600);
    assert.equal((await stat(key)).mode & 0o777, 0o600);
    assert.deepEqual((await readTopologyBefore(state, key, run)).data, { rowCount: 3 });
    await assert.rejects(readTopologyBefore(state, key, randomUUID()), /other-run/u);
    const wrongKey = join(directory, "other-key");
    await writeFile(wrongKey, digest("0"), { mode: 0o600 });
    await assert.rejects(readTopologyBefore(state, wrongKey, run), /before-file/u);
    const decoded = JSON.parse(JSON.parse(contents).payload);
    const payload = JSON.stringify({ ...decoded, schemaVersion: decoded.schemaVersion + 1 });
    const mac = comparisonFingerprint(Buffer.from(await readFile(key, "utf8"), "hex"), "before-file", payload);
    await writeFile(state, JSON.stringify({ mac, payload }));
    await assert.rejects(readTopologyBefore(state, key, run), /before-version/u);
    await writeFile(state, contents.slice(0, -10));
    await assert.rejects(readTopologyBefore(state, key, run), /before-file/u);
    await writeFile(state, contents.replace("rowCount", "rowOther"));
    await assert.rejects(readTopologyBefore(state, key, run), /before-file/u);
  } finally {
    await rm(directory, { recursive: true });
  }
});

const workspace = { workspace_id: "test-workspace", region_id: "test-cell", epoch: "7" };
const journal = {
  workspace_id: workspace.workspace_id,
  source_region_id: "legacy",
  target_region_id: workspace.region_id,
  started_at: "2026-01-01T00:00:00Z",
  completed_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};
const drill = {
  ...journal, id: `rollback-drill:${randomUUID()}`, status: "rolled_back", phase: "rollback-drill",
  source_epoch: "1", final_epoch: "4", recovery_fence: "4", evidence: { rollbackTested: true },
};
const completed = {
  ...journal, id: `workspace-migration:${randomUUID()}`, status: "completed", phase: "complete",
  source_epoch: "4", final_epoch: "7", recovery_fence: "4",
};
const compareJournal = (rows) => assertWorkspaceMigrationRuns(rows, [workspace], () => true, () => true);
it("checks exactly the completed move and rollback drill per workspace", () => {
  assert.doesNotThrow(() => compareJournal([drill, completed]));
  for (const [rows, reason] of [
    [[drill, completed, { ...journal, phase: "fence", status: "running" }], "extra migration attempt"],
    [[drill], "one completed run"],
    [[drill, completed, { ...completed, id: `workspace-migration:${randomUUID()}` }], "one completed run"],
    [[completed], "one rollback drill"],
  ]) {
    assert.throws(() => compareJournal(rows), new RegExp(`Cannot be checked .*workspace_migration_runs.*${reason}`, "u"));
  }
});

it("accepts epochs advanced by lease renewal and still ties them to the active placement", () => {
  const renewed = { ...completed, source_epoch: "5", recovery_fence: "5", final_epoch: "9" };
  const rows = [{ ...drill, final_epoch: "5", recovery_fence: "5" }, renewed];
  assert.doesNotThrow(() => assertWorkspaceMigrationRuns(rows, [{ ...workspace, epoch: "9" }], () => true, () => true));
  assert.throws(() => compareJournal(rows), /does not match the move evidence/u);
});

it("accepts one verified built-in retry after rolling back the first attempt", () => {
  const failure = {
    ...journal, id: `workspace-migration:${randomUUID()}`, status: "failed", phase: "rollback",
    source_epoch: "4", final_epoch: null, recovery_fence: "4",
    evidence: { errorCode: "DATAFN_MIGRATION_ROLLED_BACK", rollbackRequired: true },
  };
  const retry = { ...completed, source_epoch: "7", recovery_fence: "7", final_epoch: "10" };
  const placement = { ...workspace, epoch: "10" };
  const compareRetry = (attempt) => assertWorkspaceMigrationRuns([drill, attempt, retry], [placement], () => true, () => true);
  assert.doesNotThrow(() => compareRetry(failure));
  assert.throws(() => compareRetry({ ...failure, recovery_fence: "3" }), /does not match the move evidence/u);
});
