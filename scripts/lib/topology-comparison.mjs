import { readFile } from "node:fs/promises";
import { TOPOLOGY_CUTOVER_ID } from "../../packages/db/dist/src/topology-kept-tables.js";
import { sha256 } from "./production-deployment.mjs";

const sha256Pattern = /^[a-f0-9]{64}$/u;
const commitPattern = /^[a-f0-9]{40}$/u;

function invalid(field) {
  return new Error(`TOPOLOGY_COMPARISON_INVALID:${field}`);
}

function requireFields(value, name, fields) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(name);
  }
  const unknown = Object.keys(value).find((field) => !fields.includes(field));
  if (unknown !== undefined) throw invalid(`${name}.unknown-field`);
  const missing = fields.find((field) => !Object.hasOwn(value, field));
  if (missing) throw invalid(`${name}.${missing}`);
}

function matches(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

function isUtcTimestamp(value) {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

// The result of the independent comparison of before and after the move. Only
// a complete, passing result in exactly this format is accepted.
export function parseTopologyComparison(contents) {
  let value;
  try {
    value = JSON.parse(contents);
  } catch {
    throw invalid("json");
  }
  requireFields(value, "result-file", [
    "schemaVersion",
    "kind",
    "result",
    "differences",
    "comparedAt",
    "sourceCommit",
    "cutover",
    "databaseFingerprints",
    "before",
    "after",
  ]);
  if (value.schemaVersion !== 1) throw invalid("schemaVersion");
  if (value.kind !== "skillplane-topology-comparison") throw invalid("kind");
  if (value.result !== "pass" || value.differences !== 0) {
    throw new Error("TOPOLOGY_COMPARISON_NOT_PASSED");
  }
  if (!isUtcTimestamp(value.comparedAt)) throw invalid("comparedAt");
  if (!matches(value.sourceCommit, commitPattern)) throw invalid("sourceCommit");
  requireFields(value.cutover, "cutover", ["id", "completedAt"]);
  if (!isUtcTimestamp(value.cutover.completedAt)) throw invalid("cutover.completedAt");
  requireFields(value.databaseFingerprints, "databaseFingerprints", [
    "control",
    "cells",
  ]);
  const { control, cells } = value.databaseFingerprints;
  if (cells === null || typeof cells !== "object" || Array.isArray(cells)) {
    throw invalid("databaseFingerprints.cells");
  }
  if (
    [control, ...Object.values(cells)].some(
      (fingerprint) => !matches(fingerprint, sha256Pattern),
    )
  ) {
    throw invalid("databaseFingerprints");
  }
  for (const side of ["before", "after"]) {
    requireFields(value[side], side, ["sha256"]);
    if (!matches(value[side].sha256, sha256Pattern)) throw invalid(`${side}.sha256`);
  }
  // JSON.parse keeps the last of two equal keys and rounds numbers. Neither may
  // hide a failed result, so the text must say exactly what was read from it.
  if (contents.replace(/\s+/gu, "") !== JSON.stringify(value)) {
    throw invalid("ambiguous-json");
  }
  return value;
}

export async function readTopologyComparison(path) {
  if (!path) throw new Error("TOPOLOGY_COMPARISON_REQUIRED");
  let contents;
  try {
    contents = await readFile(path, "utf8");
  } catch {
    throw new Error("TOPOLOGY_COMPARISON_REQUIRED");
  }
  return { comparison: parseTopologyComparison(contents), sha256: sha256(contents) };
}

function sameFingerprints(left, right) {
  const regions = Object.keys(left.cells);
  return (
    left.control === right.control &&
    regions.length === Object.keys(right.cells).length &&
    regions.every((region) => left.cells[region] === right.cells[region])
  );
}

// Binds the comparison to the move that the control database recorded. The
// databases in use may have gained a cell since, but each one the move wrote
// to must still be the same.
export function assertComparisonMatchesMove(comparison, move, current) {
  const recorded = move.databaseFingerprints;
  if (
    current.control !== recorded.control ||
    Object.entries(recorded.cells).some(
      ([region, fingerprint]) => current.cells[region] !== fingerprint,
    )
  ) {
    throw new Error("TOPOLOGY_MOVE_DATABASES_CHANGED");
  }
  const mismatch = Object.entries({
    databaseFingerprints: sameFingerprints(comparison.databaseFingerprints, recorded),
    sourceCommit: comparison.sourceCommit === move.sourceCommit,
    "cutover.id": comparison.cutover.id === TOPOLOGY_CUTOVER_ID,
    "cutover.completedAt": comparison.cutover.completedAt === move.completedAt,
    comparedAt: Date.parse(comparison.comparedAt) >= Date.parse(move.completedAt),
  }).find(([, matches]) => !matches);
  if (mismatch) throw new Error(`TOPOLOGY_COMPARISON_OTHER_MOVE:${mismatch[0]}`);
}
