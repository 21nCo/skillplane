import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readFile, realpath, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TOPOLOGY_CUTOVER_ID } from "../../packages/db/dist/src/topology-kept-tables.js";
import { root, sha256 } from "./production-deployment.mjs";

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

const beforeVersion = 1;
const beforeKind = "skillplane-topology-before";
const comparisonFileMode = 0o600;

function inside(parent, path) {
  const fromParent = relative(parent, path);
  return (
    !isAbsolute(fromParent) &&
    fromParent !== ".." &&
    !fromParent.startsWith(`..${sep}`)
  );
}

// Refuse aliases into the checkout and symlinks at the file itself. Require
// the owner-only directory and file before reading any contents.
async function privatePath(file) {
  const path = resolve(file);
  const parent = await realpath(dirname(path));
  if (inside(root, path) || inside(await realpath(root), parent)) {
    throw invalid("path-in-repository");
  }
  const info = await lstat(parent);
  if (info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    throw invalid("directory-mode");
  }
  return join(parent, basename(path));
}

async function readPrivateFile(file) {
  const handle = await open(await privatePath(file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 ||
        info.uid !== process.getuid() || (info.mode & 0o777) !== comparisonFileMode) {
      throw invalid("file-mode");
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

export async function writePrivateComparisonFile(file, contents) {
  const path = await privatePath(file);
  const temp = join(dirname(path), `.comparison-${randomBytes(16).toString("hex")}`);
  const handle = await open(temp, "wx", comparisonFileMode);
  try {
    try {
      await handle.chmod(comparisonFileMode);
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(temp, path);
  } finally {
    await unlink(temp);
  }
}

export function comparisonFingerprint(key, scope, value) {
  return createHmac("sha256", key)
    .update(JSON.stringify(scope))
    .update("\n")
    .update(value)
    .digest("hex");
}

export async function writeTopologyBefore(file, keyFile, capture) {
  // Validate both destinations before starting the capture.
  if (await privatePath(file) === await privatePath(keyFile)) throw invalid("paths");
  const key = randomBytes(32);
  const run = randomBytes(16).toString("hex");
  const data = await capture(key);
  const payload = JSON.stringify({ schemaVersion: beforeVersion, kind: beforeKind, run, data });
  const mac = comparisonFingerprint(key, "before-file", payload);
  await writePrivateComparisonFile(keyFile, key.toString("hex"));
  await writePrivateComparisonFile(file, JSON.stringify({ mac, payload }));
  return run;
}

export async function readTopologyBefore(file, keyFile, run) {
  const [contents, keyText] = await Promise.all([
    readPrivateFile(file),
    readPrivateFile(keyFile),
  ]);
  if (!matches(keyText, sha256Pattern)) throw invalid("key-file");
  const key = Buffer.from(keyText, "hex");
  let decoded;
  try {
    const { mac, payload } = JSON.parse(contents);
    if (!matches(mac, sha256Pattern) || typeof payload !== "string" ||
        JSON.stringify({ mac, payload }) !== contents) throw invalid("before-file");
    const expected = comparisonFingerprint(key, "before-file", payload);
    if (!timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(expected, "hex"))) {
      throw invalid("before-file");
    }
    decoded = JSON.parse(payload);
  } catch {
    throw invalid("before-file");
  }
  if (decoded.schemaVersion !== beforeVersion || decoded.kind !== beforeKind) {
    throw invalid("before-version");
  }
  if (typeof run !== "string" || decoded.run !== run) throw invalid("other-run");
  return { key, data: decoded.data, sha256: sha256(contents) };
}
