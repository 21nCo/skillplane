import { DatabaseSync } from "node:sqlite";
import { existsSync, chmodSync, lstatSync, readlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ProjectionRecord } from "./projections.js";
import { randomUUID } from "node:crypto";
import {
  canonicalizeBundle,
  stableJson,
  verifyBundleDigest,
  type CanonicalBundle,
} from "@skillplane/storage";
import { safeDirectory, readSafe, writeAtomic, hash } from "./files.js";
import {
  RuntimeError,
  workspaceKey,
  type Snapshot,
  type VersionInfo,
  type WorkspaceRef,
} from "./contracts.js";

export type CachedSnapshot = Omit<Snapshot, "bundle"> & {
  digest: string;
};

export function cacheKey(
  workspace: WorkspaceRef,
  skillId: string,
  versionId: string,
): string {
  return `cache:${workspaceKey(workspace)}:${skillId}:${versionId}`;
}

export function assertCachedDigest(
  store: LocalStore,
  key: string,
  version: VersionInfo,
): void {
  const cached = store.get<CachedSnapshot>(key);
  if (
    cached &&
    (cached.version.id !== version.id ||
      cached.version.digest !== version.digest ||
      cached.digest !== version.digest)
  )
    throw new RuntimeError("DIGEST_MISMATCH");
}

/** A link can survive an interrupted SQLite commit. */
export function projectionLinked(record: ProjectionRecord): boolean {
  return (
    existsSync(record.path) &&
    lstatSync(record.path).isSymbolicLink() &&
    resolve(dirname(record.path), readlinkSync(record.path)) === record.generation
  );
}

export class LocalStore {
  readonly db: DatabaseSync;
  readonly root: string;
  constructor(root: string) {
    this.root = safeDirectory(root);
    const path = join(root, "runtime.sqlite");
    if (
      existsSync(path) &&
      (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
    )
      throw new RuntimeError("UNSAFE_FILE");
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    // Published pre-kind runtimes share this store and treat every skill and
    // version row as a skill, so instructions documents live in their own
    // instructions and instructions_version tables with the same columns.
    // skill_kind came only from unreleased builds of this change and is dropped.
    // busy_timeout comes first: opening the WAL database while another process
    // holds its lock (closing, recovering or writing) must wait, not fail.
    this.db
      .exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      -- Older instruction writers reserve one of these keys before touching the target.
      CREATE TRIGGER IF NOT EXISTS fence_legacy_instruction_write BEFORE INSERT ON kv
      WHEN NEW.key GLOB 'instruction-uninstall:*' OR NEW.key GLOB 'instruction-journal:*:*'
      BEGIN
        WITH legacy(suffix) AS (
          SELECT CASE WHEN NEW.key GLOB 'instruction-uninstall:*'
            THEN substr(NEW.key, length('instruction-uninstall:') + 1) || ':'
            ELSE substr(NEW.key, length('instruction-journal:') + 1)
          END
        ), guarded(prefix) AS (
          SELECT 'instruction-guarded-journal:' || substr(suffix, 1, instr(suffix, ':'))
          FROM legacy
        )
        SELECT RAISE(ABORT, 'RECOVERY_PENDING') FROM guarded
        WHERE EXISTS (SELECT 1 FROM kv WHERE substr(key, 1, length(prefix)) = prefix);
      END;
      CREATE TABLE IF NOT EXISTS projection_owner (projection_id TEXT NOT NULL, project TEXT NOT NULL, PRIMARY KEY(projection_id, project));
      CREATE INDEX IF NOT EXISTS projection_owner_project ON projection_owner(project, projection_id);
      CREATE TABLE IF NOT EXISTS workspace (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS skill (id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspace(id), slug TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, current TEXT, UNIQUE(workspace,slug));
      CREATE TABLE IF NOT EXISTS version (id TEXT PRIMARY KEY, skill TEXT NOT NULL REFERENCES skill(id), digest TEXT NOT NULL, state TEXT NOT NULL, semantic TEXT, base TEXT, bump TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL, learning TEXT NOT NULL, reason TEXT);
      DROP TABLE IF EXISTS skill_kind;
      CREATE TABLE IF NOT EXISTS instructions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspace(id), slug TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, current TEXT, UNIQUE(workspace,slug));
      CREATE TABLE IF NOT EXISTS instructions_version (id TEXT PRIMARY KEY, skill TEXT NOT NULL REFERENCES instructions(id), digest TEXT NOT NULL, state TEXT NOT NULL, semantic TEXT, base TEXT, bump TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL, learning TEXT NOT NULL, reason TEXT);
      CREATE TABLE IF NOT EXISTS mutation (key TEXT PRIMARY KEY, hash TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage (id TEXT PRIMARY KEY, payload TEXT NOT NULL, uploaded INTEGER NOT NULL DEFAULT 0);
    `);
    if (!this.get("installation")) this.set("installation", randomUUID());
  }
  close(): void {
    this.db.close();
  }
  // Typed deserialization is the boundary of this private metadata registry.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  get<T = unknown>(key: string): T | undefined {
    const row = this.db.prepare("SELECT value FROM kv WHERE key=?").get(key);
    return row ? (JSON.parse(String(row.value)) as T) : undefined;
  }
  set(key: string, value: unknown): void {
    this.db
      .prepare(
        "INSERT INTO kv VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(key, stableJson(value));
  }
  delete(key: string): void {
    this.db.prepare("DELETE FROM kv WHERE key=?").run(key);
  }
  entries<T>(prefix: string): [string, T][] {
    return this.db
      .prepare("SELECT key,value FROM kv WHERE substr(key,1,?)=? ORDER BY key")
      .all(prefix.length, prefix)
      .map((r) => [String(r.key), JSON.parse(String(r.value)) as T]);
  }
  /** Bind a verified snapshot inside the caller's write transaction. */
  bindSnapshot({ workspace, skill, version, digest }: CachedSnapshot): void {
    const key = cacheKey(workspace, skill.id, version.id);
    if (digest !== version.digest) throw new RuntimeError("DIGEST_MISMATCH");
    assertCachedDigest(this, key, version);
    // An interrupted install can own the link before recovery commits its binding.
    for (const [, pending] of this.entries<ProjectionRecord>("journal:")) {
      if (
        pending.digest !== digest &&
        cacheKey(pending.workspace, pending.skill.id, pending.version.id) === key &&
        projectionLinked(pending)
      )
        throw new RuntimeError("DIGEST_MISMATCH");
    }
    this.set(key, { workspace, skill, version, digest });
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  // Idempotency responses retain the operation-specific response type.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  replay<T>(key: string, request: unknown): T | undefined {
    const row = this.db
      .prepare("SELECT hash,result FROM mutation WHERE key=?")
      .get(key);
    if (!row) return undefined;
    if (row.hash !== hash(stableJson(request)))
      throw new RuntimeError("IDEMPOTENCY_CONFLICT");
    return JSON.parse(String(row.result)) as T;
  }
  remember(key: string, request: unknown, result: unknown): void {
    this.db
      .prepare("INSERT INTO mutation VALUES(?,?,?)")
      .run(key, hash(stableJson(request)), stableJson(result));
  }
  putBundle(bundle: CanonicalBundle): void {
    if (`sha256:${hash(bundle.bytes)}` !== bundle.digest)
      throw new RuntimeError("DIGEST_MISMATCH");
    const path = this.bundlePath(bundle.digest);
    if (existsSync(path)) {
      if (hash(readSafe(path)) !== bundle.digest.slice(7))
        throw new RuntimeError("DIGEST_MISMATCH");
    } else writeAtomic(path, bundle.bytes);
  }
  bundlePath(digest: string): string {
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new RuntimeError("DIGEST_INVALID");
    return join(this.root, "bundles", digest.slice(7) + ".zip");
  }
  async bundle(digest: string): Promise<CanonicalBundle> {
    const bytes = readSafe(this.bundlePath(digest));
    if (hash(bytes) !== digest.slice(7)) throw new RuntimeError("DIGEST_MISMATCH");
    const bundle = await verifyBundleDigest(await canonicalizeBundle(bytes), digest);
    if (!bundle || !bytes.equals(bundle.bytes))
      throw new RuntimeError("DIGEST_MISMATCH");
    return bundle;
  }
}
