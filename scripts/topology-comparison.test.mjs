import assert from "node:assert/strict";
import { it } from "node:test";
import {
  assertComparisonMatchesMove,
  parseTopologyComparison,
} from "./lib/topology-comparison.mjs";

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
