import { requireValue } from "./contracts.js";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import {
  bundleEntrypoint,
  bundleKind,
  stableJson,
  unrepresentableTreeProblem,
  windowsPathCollisionKey,
  type CanonicalBundle,
} from "@skillplane/storage";
import { projectionLinked, type LocalStore } from "./store.js";
import {
  afterFileReplacement,
  directoryIdentity,
  fileRevision,
  hash,
  inventory,
  linkedRevision,
  readSafe,
  renameSource,
  safeDirectory,
  sameFile,
  sameFileRevision,
  syncDirectory,
  writeAtomic,
  type AtomicWriteTemp,
  type DirectoryIdentity,
  type FileIdentity,
  type FileRevision,
  type GuardedWrite,
  type StagedFile,
  type StagedTemp,
} from "./files.js";
import {
  RuntimeError,
  workspaceKey,
  type InstructionTarget,
  type Snapshot,
  type Target,
} from "./contracts.js";
import { trustEnvelope, trustExpands, type TrustEnvelope } from "./trust.js";
import {
  instructionPath,
  projectionName,
  renderLauncher,
  targetDirectory,
} from "./adapters.js";
import { UsageQueue } from "./analytics.js";
export type ProjectionFault =
  | "before-write"
  | "after-stage"
  | "before-swap"
  | "after-rename"
  | "after-swap"
  | "before-unlink"
  | "before-discard"
  | "after-mark"
  | "before-backup"
  | "before-generation"
  | "before-restore-sync"
  | "before-recover-sync";
/** Instruction target IDs share the owner ledger with skill projection IDs. */
export const INSTRUCTIONS_ID_PREFIX = "instructions-";
export interface ProjectionRecord {
  project?: string;
  replacesId?: string;
  formatVersion: 1;
  id: string;
  eventId: string;
  installationId: string;
  name: string;
  target: Target;
  path: string;
  generation: string;
  workspace: Snapshot["workspace"];
  skill: Snapshot["skill"];
  version: Snapshot["version"];
  digest: string;
  synchronizedAt: string;
  trust: TrustEnvelope;
  files: Record<string, string>;
}
export function assertProjectionSupported(
  bundle: CanonicalBundle,
  platform: NodeJS.Platform = process.platform,
): void {
  if (bundleKind(bundle.skill) !== "skill")
    throw new RuntimeError(
      "PROJECTION_KIND_UNSUPPORTED",
      "Instructions documents are not projected as skills",
    );
  if (bundle.skill.formatVersion === 2)
    throw new RuntimeError(
      "COMPOSITION_RESOLUTION_REQUIRED",
      "Use native MCP skill_resolve for composed skills; local projections cannot materialize dependency closures",
    );
  if (platform === "darwin") {
    const problem = unrepresentableTreeProblem(
      bundle.files.keys(),
      windowsPathCollisionKey,
    );
    if (problem) throw new RuntimeError("PROJECTION_COLLISION", problem);
  }
}
/** A filesystem alias must not turn a partial snapshot into a trusted inventory. */
export function assertSnapshotInventory(
  bundle: CanonicalBundle,
  files: Record<string, string>,
  prefix = "",
): void {
  // HFS+ can list a decomposed spelling for a manifest path stored in NFC.
  const actual = new Map<string, string>();
  for (const [path, digest] of Object.entries(files)) {
    if (!path.startsWith(prefix)) continue;
    const name = path.slice(prefix.length).normalize("NFC");
    if (actual.has(name)) throw new RuntimeError("PROJECTION_DIVERGED");
    actual.set(name, digest);
  }
  if (
    actual.size !== bundle.manifest.fileCount ||
    bundle.manifest.files.some((file) => actual.get(file.path) !== file.sha256)
  )
    throw new RuntimeError("PROJECTION_DIVERGED");
}
/** A reused resolve directory may also contain agent output or another writer's temp. */
export function verifyResolvedFiles(bundle: CanonicalBundle, root: string): void {
  const listings = new Map<string, Set<string>>();
  for (const { path, sha256 } of bundle.manifest.files) {
    let current = root;
    for (const part of path.split("/")) {
      let names = listings.get(current);
      if (!names) {
        safeDirectory(current, false);
        names = new Set(readdirSync(current).map((name) => name.normalize("NFC")));
        listings.set(current, names);
      }
      if (!names.has(part)) throw new RuntimeError("PROJECTION_DIVERGED");
      current = join(current, part);
    }
    if (hash(readSafe(current)) !== sha256)
      throw new RuntimeError("PROJECTION_DIVERGED");
  }
}
function validateVersion(snapshot: Snapshot): void {
  if (
    !/^[A-Za-z0-9:_-]{1,160}$/.test(snapshot.version.id) ||
    (snapshot.version.semanticVersion !== null &&
      !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(snapshot.version.semanticVersion))
  )
    throw new RuntimeError("VERSION_ID_INVALID");
  if (snapshot.bundle.digest !== snapshot.version.digest)
    throw new RuntimeError("DIGEST_MISMATCH");
  if (snapshot.version.state !== "published")
    throw new RuntimeError("VERSION_NOT_PUBLISHED");
}
export class Projections {
  readonly instructions: InstructionProjections;
  constructor(
    readonly store: LocalStore,
    readonly fault?: (point: ProjectionFault) => void,
  ) {
    this.instructions = new InstructionProjections(store, fault);
    this.store.transaction(() => {
      if (this.store.get("projection-owners:migrated")) return;
      const indexed = new Set<string>();
      for (const [key, ids] of this.store.entries<string[]>("project-projections:")) {
        const project = key.slice("project-projections:".length);
        for (const id of ids) {
          // Do not import ghost owners of previously uninstalled projections.
          if (!this.store.get(`projection:${id}`)) continue;
          this.addOwner(id, project);
          indexed.add(id);
        }
      }
      for (const [, record] of this.store.entries<ProjectionRecord>("projection:")) {
        // Existing per-ID owners take precedence over the historical installer.
        // Ownerless legacy records still need backfilling even if another ID has a ledger.
        if (record.project && !indexed.has(record.id))
          this.addOwner(record.id, record.project);
      }
      for (const [key] of this.store.entries("project-projections:"))
        this.store.delete(key);
      this.store.set("projection-owners:migrated", true);
    });
  }
  get(id: string): ProjectionRecord {
    const record = this.store.get<ProjectionRecord>(`projection:${id}`);
    if (!record) throw new RuntimeError("PROJECTION_NOT_FOUND");
    return record;
  }
  owners(record: ProjectionRecord): string[] {
    return this.store.db
      .prepare(
        "SELECT project FROM projection_owner WHERE projection_id=? ORDER BY project",
      )
      .all(record.id)
      .map((row) => String(row.project));
  }
  projectIds(project: string): string[] {
    return this.store.db
      .prepare(
        `SELECT projection_id FROM projection_owner WHERE project=? AND projection_id NOT LIKE '${INSTRUCTIONS_ID_PREFIX}%' ORDER BY projection_id`,
      )
      .all(resolve(project))
      .map((row) => String(row.projection_id));
  }
  private addOwner(id: string, project: string): void {
    this.store.db
      .prepare("INSERT OR IGNORE INTO projection_owner VALUES (?,?)")
      .run(id, resolve(project));
  }
  private assertReplacementOwner(record: ProjectionRecord, project: string): void {
    const owners = this.owners(record);
    if (
      !owners.includes(resolve(project)) ||
      owners.some((owner) => owner !== resolve(project))
    )
      throw new RuntimeError(
        "PROJECTION_COLLISION",
        "Destination is owned by another project",
      );
  }
  private rememberOwner(record: ProjectionRecord, project: string): void {
    this.addOwner(record.id, project);
    if (record.replacesId) {
      this.store.db
        .prepare("DELETE FROM projection_owner WHERE projection_id=?")
        .run(record.replacesId);
      this.store.delete(`projection:${record.replacesId}`);
    }
  }
  private assertCurrent(record: ProjectionRecord): void {
    if (this.store.get(`uninstall-journal:${record.id}`))
      throw new RuntimeError("PROJECTION_BUSY");
    if (
      this.store.get<ProjectionRecord>(`projection:${record.id}`)?.generation !==
      record.generation
    )
      throw new RuntimeError(
        "PROJECTION_CHANGED",
        "Projection changed; run sync again",
      );
  }
  private verifyForSync(record: ProjectionRecord): boolean {
    try {
      lstatSync(record.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      safeDirectory(dirname(record.path));
      return false;
    }
    this.verify(record);
    return true;
  }
  private verifyLink(record: ProjectionRecord): void {
    safeDirectory(dirname(record.path));
    if (
      !lstatSync(record.path).isSymbolicLink() ||
      resolve(dirname(record.path), readlinkSync(record.path)) !== record.generation
    )
      throw new RuntimeError("PROJECTION_DIVERGED");
  }
  verify(record: ProjectionRecord): void {
    this.verifyLink(record);
    if (stableJson(inventory(record.generation)) !== stableJson(record.files))
      throw new RuntimeError("PROJECTION_DIVERGED");
  }
  recover(instructions = true): string[] {
    const recovered: string[] = [];
    for (const [, record] of this.store.entries<ProjectionRecord>(
      "uninstall-journal:",
    )) {
      this.finishUninstall(record);
      recovered.push(record.id);
    }
    this.store.transaction(() => {
      for (const [key, record] of this.store.entries<ProjectionRecord>("journal:")) {
        if (projectionLinked(record)) {
          this.verify(record);
          this.store.bindSnapshot(record);
          const prior = this.store.get<ProjectionRecord>(`projection:${record.id}`);
          if (prior && prior.generation !== record.generation)
            this.store.set(`history:${record.id}:${prior.eventId}`, prior);
          this.store.set(`projection:${record.id}`, record);
          if (record.project) this.rememberOwner(record, record.project);
          this.recordInstall(record);
          recovered.push(record.id);
        }
        // Staged generations are retained for inspection, never mistaken for a live projection.
        this.store.delete(key);
      }
    });
    return instructions ? [...recovered, ...this.instructions.recover()] : recovered;
  }
  private validateSnapshot(snapshot: Snapshot): void {
    assertProjectionSupported(snapshot.bundle);
    validateVersion(snapshot);
  }
  private approvedTrust(
    snapshot: Snapshot,
    id: string,
    old: ProjectionRecord | undefined,
  ): TrustEnvelope {
    const trust = trustEnvelope(snapshot.bundle);
    const approval = this.store.get<string>(`trust:${id}`);
    if (
      (old
        ? trustExpands(old.trust, trust)
        : Object.keys(trust.scripts).length > 0 ||
          trust.network.length > 0 ||
          trust.frontmatterDigest !== hash("") ||
          trust.executionDeclarations.length > 0) &&
      approval !== snapshot.bundle.digest
    ) {
      this.store.set(`pending-trust:${id}`, {
        digest: snapshot.bundle.digest,
        trust,
        source: workspaceKey(snapshot.workspace),
        skillId: snapshot.skill.id,
      });
      throw new RuntimeError(
        "TRUST_APPROVAL_REQUIRED",
        `Review projection ${id} digest ${snapshot.bundle.digest} with doctor, then approve-trust ${id} ${snapshot.bundle.digest}`,
      );
    }
    return trust;
  }
  private assertVacant(path: string): void {
    try {
      lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    throw new RuntimeError("PROJECTION_COLLISION", `Unowned target exists: ${path}`);
  }
  private destination(
    snapshot: Snapshot,
    target: Target,
    project: string,
    name: string,
  ) {
    this.validateSnapshot(snapshot);
    projectionName(name, target);
    const root = targetDirectory(target, project);
    const path = join(root, name);
    const id = hash(
      `${path}\0${workspaceKey(snapshot.workspace)}\0${snapshot.skill.id}`,
    ).slice(0, 32);
    const old = this.store.get<ProjectionRecord>(`projection:${id}`);
    return { path, id, old };
  }
  /** Gather every exact approval before the first installation. sync rechecks at write time. */
  checkTrust(snapshot: Snapshot, target: Target, project: string, name: string) {
    const { id, old } = this.destination(snapshot, target, project, name);
    this.approvedTrust(snapshot, id, old);
  }
  sync(
    snapshot: Snapshot,
    target: Target,
    project: string,
    name = snapshot.skill.slug,
  ): ProjectionRecord {
    const { path, id, old } = this.destination(snapshot, target, project, name);
    const root = safeDirectory(dirname(path));
    if (
      old?.version.id === snapshot.version.id &&
      old.digest !== snapshot.bundle.digest
    )
      throw new RuntimeError("DIGEST_MISMATCH");
    const replaced = old
      ? undefined
      : this.store
          .entries<ProjectionRecord>("projection:")
          .map(([, record]) => record)
          .find((record) => record.path === path);
    const sameState =
      old?.digest === snapshot.bundle.digest &&
      old.version.id === snapshot.version.id &&
      old.path === path &&
      old.target.adapter === target.adapter &&
      old.target.scope === target.scope &&
      stableJson(old.target.policy) === stableJson(target.policy);
    const changing = replaced ?? (sameState ? undefined : old);
    if (changing) this.assertReplacementOwner(changing, project);
    const existing = old ?? replaced;
    const present = existing ? this.verifyForSync(existing) : false;
    if (!existing) this.assertVacant(path);
    const trust = this.approvedTrust(snapshot, id, old);
    if (present && sameState) {
      this.store.putBundle(snapshot.bundle);
      return this.store.transaction(() => {
        this.assertCurrent(old);
        this.store.bindSnapshot(old);
        // Content was hashed before acquiring the writer lock. Protocol writers
        // replace generations, so only identity and the owned link need rechecking.
        this.verifyLink(old);
        this.rememberOwner(old, project);
        return old;
      });
    }
    this.fault?.("before-write");
    this.store.putBundle(snapshot.bundle);
    const generation = safeDirectory(
      join(dirname(root), ".skillplane-projections", id, randomUUID()),
    );
    const synchronizedAt = new Date().toISOString();
    const record: ProjectionRecord = {
      ...(replaced ? { replacesId: replaced.id } : {}),
      formatVersion: 1,
      project: resolve(project),
      id,
      eventId: randomUUID(),
      installationId: requireValue(this.store.get<string>("installation")),
      name,
      target,
      path,
      generation,
      workspace: snapshot.workspace,
      skill: snapshot.skill,
      version: snapshot.version,
      digest: snapshot.bundle.digest,
      synchronizedAt,
      trust,
      files: {},
    };
    for (const [file, bytes] of snapshot.bundle.files)
      writeAtomic(join(generation, "snapshot", file), bytes);
    // The portable manifest excludes installation paths and credentials.
    writeAtomic(
      join(generation, "projection.json"),
      stableJson({
        formatVersion: 1,
        id,
        workspace: snapshot.workspace,
        skill: snapshot.skill,
        version: snapshot.version,
        digest: snapshot.bundle.digest,
        synchronizedAt,
        policy: target.policy,
        trust,
      }),
    );
    writeAtomic(
      join(generation, "SKILL.md"),
      renderLauncher({
        home: this.store.root,
        id,
        name,
        description: snapshot.skill.description,
        target,
        source: workspaceKey(snapshot.workspace),
        version: snapshot.version.semanticVersion ?? snapshot.version.id,
        digest: snapshot.bundle.digest,
        synchronizedAt,
        body: new TextDecoder().decode(snapshot.bundle.files.get("SKILL.md")),
      }),
    );
    record.files = inventory(generation);
    if (process.platform === "darwin")
      assertSnapshotInventory(snapshot.bundle, record.files, "snapshot/");
    this.store.set(`journal:${id}:${record.eventId}`, record);
    this.fault?.("before-swap");
    this.store.transaction(() => {
      if (existing) this.assertCurrent(existing);
      if (changing) this.assertReplacementOwner(changing, project);
      if (existing) this.verifyForSync(existing);
      else this.assertVacant(path);
      this.store.bindSnapshot(record);
      const link = join(root, `.skillplane-link-${randomUUID()}`);
      symlinkSync(relative(root, generation), link, "dir");
      renameSync(link, path);
      syncDirectory(root);
      this.fault?.("after-swap");
      if (old) this.store.set(`history:${id}:${old.eventId}`, old);
      this.store.set(`projection:${id}`, record);
      this.rememberOwner(record, project);
      this.store.delete(`journal:${id}:${record.eventId}`);
      this.store.delete(`pending-trust:${id}`);
      this.store.delete(`refresh:${id}`);
      this.recordInstall(record);
    });
    return record;
  }
  private recordInstall(record: ProjectionRecord): void {
    new UsageQueue(this.store).record({
      id: record.eventId,
      timestamp: record.synchronizedAt,
      type: "skill_projected",
      workspace: workspaceKey(record.workspace),
      skillId: record.skill.id,
      versionId: record.version.id,
      projectionId: record.id,
      installationId: record.installationId,
      agent: record.target.adapter,
      model: "unknown",
      modelTrust: "caller-declared",
      sessionId: null,
      delivery: "projection",
      freshness: record.target.policy.mode === "pinned" ? "pinned" : "verified",
      confidence: "observed",
      evidence: null,
    });
  }
  approve(id: string, digest: string): void {
    const pending = this.store.get<{
      digest: string;
    }>(`pending-trust:${id}`);
    if (pending?.digest !== digest) throw new RuntimeError("TRUST_APPROVAL_STALE");
    this.store.set(`trust:${id}`, digest);
  }
  /** Whether the installed version is one that someone rolled back to. */
  rolledBack({ id, version, target: { policy } }: ProjectionRecord): boolean {
    return (
      policy.mode === "pinned" &&
      this.store.get<string>(`rollback:${id}`) === version.id
    );
  }
  async rollback(id: string): Promise<ProjectionRecord> {
    const current = this.get(id);
    const owners = this.owners(current);
    if (owners.length !== 1)
      throw new RuntimeError(
        "PROJECTION_SHARED",
        "Rollback requires one owning project",
      );
    const project = requireValue(owners[0]);
    this.verify(current);
    const previous = this.store
      .entries<ProjectionRecord>(`history:${id}:`)
      .map(([, value]) => value)
      .filter(
        (value) =>
          value.generation !== current.generation && value.digest !== current.digest,
      )
      .sort((a, b) => b.synchronizedAt.localeCompare(a.synchronizedAt))[0];
    if (!previous) throw new RuntimeError("ROLLBACK_UNAVAILABLE");
    if (stableJson(inventory(previous.generation)) !== stableJson(previous.files))
      throw new RuntimeError("PROJECTION_DIVERGED");
    const bundle = await this.store.bundle(previous.digest);
    // Explicit rollback selects an already-reviewed immutable version. Pin the
    // restored snapshot so the next invocation cannot immediately advance again.
    this.store.set(`trust:${id}`, previous.digest);
    // Tells this pin from a configured one. Set first: it counts only once the
    // installed record is pinned to this version.
    this.store.set(`rollback:${id}`, previous.version.id);
    return this.sync(
      {
        workspace: previous.workspace,
        skill: previous.skill,
        version: previous.version,
        bundle,
      },
      {
        ...previous.target,
        directory: dirname(previous.path),
        policy: {
          mode: "pinned",
          version: { kind: "pinned", id: previous.version.id },
        },
      },
      project,
      previous.name,
    );
  }
  private finishUninstall(record: ProjectionRecord): void {
    this.store.transaction(() => {
      const current = this.store.get<ProjectionRecord>(`projection:${record.id}`);
      // A stale journal must never remove a newer generation.
      if (current && current.generation !== record.generation) {
        this.store.delete(`uninstall-journal:${record.id}`);
        return;
      }
      if (this.owners(record).length > 1) throw new RuntimeError("PROJECTION_SHARED");
      safeDirectory(dirname(record.path));
      if (this.verifyForSync(record)) {
        this.fault?.("before-unlink");
        unlinkSync(record.path);
        syncDirectory(dirname(record.path));
      }
      this.store.delete(`projection:${record.id}`);
      this.store.db
        .prepare("DELETE FROM projection_owner WHERE projection_id=?")
        .run(record.id);
      this.store.delete(`uninstall-journal:${record.id}`);
    });
  }
  uninstall(id: string, project?: string): void {
    const record = this.store.transaction(() => {
      const current = this.get(id);
      const owners = this.owners(current);
      if (project !== undefined) {
        const owner = resolve(project);
        if (!owners.includes(owner)) throw new RuntimeError("PROJECTION_NOT_OWNED");
        if (owners.some((value) => value !== owner)) {
          this.store.db
            .prepare("DELETE FROM projection_owner WHERE projection_id=? AND project=?")
            .run(id, owner);
          return null;
        }
      } else if (owners.length > 1)
        throw new RuntimeError(
          "PROJECTION_SHARED",
          "Remove this target from each project's configuration first",
        );
      this.verifyForSync(current);
      this.store.set(`uninstall-journal:${id}`, current);
      return current;
    });
    if (record) this.finishUninstall(record);
  }
}

/** What Skillplane wrote to one user-level agent instructions file. */
export interface InstructionRecord {
  formatVersion: 1;
  kind: "instructions";
  id: string;
  eventId: string;
  installationId: string;
  /** The project whose sync wrote this generation. */
  project: string;
  adapter: InstructionTarget["adapter"];
  /** The configured artifact name in the project's instructions catalog. */
  artifact: string;
  path: string;
  /** Immutable copy of the bytes, kept beside the target for recovery. */
  generation: string;
  workspace: Snapshot["workspace"];
  skill: Snapshot["skill"];
  version: Snapshot["version"];
  bundleDigest: string;
  /** SHA-256 of the exact bytes written to path. */
  digest: string;
  synchronizedAt: string;
}
/** A replaced generation, numbered in the order its replacements committed. */
type InstructionHistory = InstructionRecord & { sequence?: number };
/** A temp name kept until its file is renamed or removed. */
interface InstructionCleanup {
  temp: string;
  directory?: DirectoryIdentity;
  staged?: StagedTemp;
  /** When the entry was retired. Recovery adds it to entries stored without it. */
  retiredAt?: string;
  writer?: { pid: number; startedAt: string };
}
const CLEANUP_PREFIX = "instruction-cleanup:";
// Older runtimes share the store and cannot safely sweep identity-bound entries.
const GUARDED_CLEANUP_PREFIX = "instruction-guarded-cleanup:";
const JOURNAL_PREFIX = "instruction-journal:";
// Older runtimes must not finalize a write without checking its directories.
const GUARDED_JOURNAL_PREFIX = "instruction-guarded-journal:";
interface InstructionJournal {
  record: InstructionRecord;
  /** The eventId of the record this write replaces, or null for a first write. */
  basis: string | null;
  temp: string;
  /** The target directory in which a guarded sync stages its temp file. */
  directory?: DirectoryIdentity;
  /** The checked generation directory for a sync that stages a new record. */
  generationDirectory?: DirectoryIdentity;
  /**
   * The device and inode of the staged temp file, which a rename keeps. Only a
   * target that is this file was installed by the write.
   */
  file?: FileIdentity;
  /** Cleanup proof for a retired write whose journal can no longer commit. */
  cleanup?: StagedFile;
  /**
   * The project a committed write claims, or null for a write that claims
   * none (a rollback), so recovery commits the same owner set as the writer
   * would have. Absent in journals written before rollback existed, which
   * only a sync wrote and which claim their record's project.
   */
  owner?: string | null;
  /**
   * The target's uninstall mark when the writer read its state, or null
   * before any uninstall. Recovery commits nothing for a target released
   * since. Absent in journals written before release marks existed.
   */
  release?: string | null;
  pid: number;
  startedAt: string;
}
type BackupDirectoryIdentity = DirectoryIdentity & { birthtimeNs?: string };
export type InstructionState =
  | "in-sync"
  | "diverged"
  | "missing"
  | "collision"
  | "not-synced"
  | "unverified"
  | "adopted";
/** A byte-for-byte copy of an instructions file, named by its digest. */
export interface InstructionBackup {
  path: string;
  /** SHA-256 of the copied bytes. */
  digest: string;
  mode: number;
  createdAt: string;
  /** The directory where the copy was saved. Absent in older backups. */
  directory?: BackupDirectoryIdentity;
  /** The saved copy itself. Required before removing it. */
  file?: FileRevision;
}
type BackupWrite = GuardedWrite & { directory: DirectoryIdentity };
/**
 * A user's own instructions file handed to Skillplane. Its original bytes are
 * kept until uninstall restores them; sync takes the file over only while it
 * still holds those bytes, for the adopted artifact, once the adopted draft or
 * a later version is published.
 */
export interface InstructionAdoption {
  formatVersion: 1;
  id: string;
  project: string;
  path: string;
  artifact: string;
  /** Scopes the draft import's idempotency keys to this adoption. */
  nonce: string;
  original: InstructionBackup;
  /**
   * Set once the draft exists: the version holding the adopted bytes, which
   * is the artifact's current version when it already held them.
   */
  draft?: ArtifactIdentity & { versionId: string; createdAt: string };
}
/** A project whose configuration still names a target uninstall released. */
export interface InstructionUnconfigure {
  id: string;
  path: string;
  project: string;
}
/** A project's claim on a target and the check that must pass to add it. */
interface InstructionClaim {
  project: string;
  assert: () => void;
}
/** What sync knew when it planned an instructions target. */
export interface InstructionPlan {
  /** The published version IDs of the snapshot's artifact. */
  published?: ReadonlySet<string>;
  /** Uninstall marks, from releases(), read before the project's configuration. */
  releases?: ReadonlyMap<string, string>;
  userHome?: string;
}
const ADOPTION_PREFIX = "instruction-adoption:";
const RELEASE_PREFIX = "instruction-release:";
const UNINSTALL_PREFIX = "instruction-uninstall:";
const UNCONFIGURE_PREFIX = "instruction-unconfigure:";
/** An uninstall that may have replaced or removed the target before it committed. */
interface InstructionUninstall {
  id: string;
  path: string;
  /** The record the uninstall replaces, or null for an adoption that never synced. */
  eventId: string | null;
  /** The digest the target holds once restored, or null when it is removed. */
  restore: string | null;
  temp: string;
  pid: number;
  startedAt: string;
  // Absent on markers from before uninstall checked the target first.
  /** The digest the checks saw at path, or null when it held no file. */
  observed?: string | null;
  /** The file that holds the restored bytes once the uninstall lands. */
  file?: FileIdentity | null;
  /** Whether a forced backup shares the original's copy, which then stays. */
  keep?: boolean;
  /**
   * The target's directory when the checks ran, or null when it did not exist.
   * Absent on markers from before uninstall recorded it.
   */
  directory?: DirectoryIdentity | null;
  /** The unconfirmed marker this one replaced, which holds none itself. */
  prior?: InstructionUninstall;
}
export interface InstructionStatus {
  id: string;
  adapter: InstructionTarget["adapter"];
  artifact: string | null;
  path: string;
  version: string | null;
  configured: boolean;
  /** The artifact this project configures here when it is not the file's. */
  configuredArtifact?: string;
  /** Projects claiming the target, shown when the file belongs to another one. */
  owners?: string[];
  /**
   * An InstructionState, or the error code sync would raise first: a catalog
   * error such as SKILL_NAME_COLLISION, or the file's inspection error.
   */
  state: string;
  /** The file's own state when state is a catalog error or unverified. */
  fileState?: string;
}
/** The workspace and artifact ID of an instructions document. */
export interface ArtifactIdentity {
  workspace: Snapshot["workspace"];
  skill: { id: string };
}
/**
 * How sync would resolve a configured target's artifact name: the identity
 * from the project's catalog, the error sync would raise, or unverified when
 * the catalog cannot be read offline and no current identity was recorded.
 */
export type InstructionResolution =
  { identity: ArtifactIdentity } | { code: string } | { unverified: true };
/** The project doctor runs for and how sync would resolve each of its targets. */
export interface InstructionStatusScope {
  project: string;
  targets: readonly { target: InstructionTarget; resolution: InstructionResolution }[];
}
type Observed =
  | { kind: "absent" }
  | { kind: "other" }
  | { kind: "file"; digest: string | null; mode: number };
const MAX_INSTRUCTIONS_BYTES = 30 * 1024 * 1024;
// A journal older than any lock-bounded write belongs to a dead writer even
// when its process ID has been reused.
const JOURNAL_LEASE_MS = 10 * 60 * 1000;
// How long recovery waits for a recorded directory to return to its path.
const RECOVERY_HOLD_MS = 24 * 60 * 60 * 1000;
function observe(path: string, forWrite = false): Observed {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    throw error;
  }
  if (!stat.isFile()) return { kind: "other" };
  if (forWrite) assertSingleLink(stat.nlink, path);
  return {
    kind: "file",
    digest:
      stat.size > MAX_INSTRUCTIONS_BYTES
        ? null
        : `sha256:${hash(forWrite ? readInstruction(path).bytes : readSafe(path, MAX_INSTRUCTIONS_BYTES))}`,
    mode: stat.mode & 0o777,
  };
}
/**
 * Refuses a file with more than one hard link: changing its mode or reading
 * it for adoption would act on a file elsewhere that shares its inode.
 */
function assertSingleLink(links: number | bigint, path: string): void {
  if (links > 1)
    throw new RuntimeError(
      "UNSAFE_FILE",
      `${path} is a hard link to another file; replace it with a regular file (copy it, remove the link, then move the copy back) and try again`,
    );
}
/**
 * Opens a regular, singly linked file without following a final symlink and
 * without blocking on a FIFO, checked through the open descriptor itself.
 * expected, when given, must be that file's identity.
 */
function openInstruction(
  path: string,
  flags: number,
  expected?: FileIdentity | null,
  singleLink = true,
): number {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_INSTRUCTIONS_BYTES))
      throw new RuntimeError("UNSAFE_FILE");
    if (singleLink) assertSingleLink(stat.nlink, path);
    if (
      expected &&
      !sameFile({ dev: String(stat.dev), ino: String(stat.ino) }, expected)
    )
      throw new RuntimeError(
        "PROJECTION_CHANGED",
        `${path} was replaced while Skillplane was using it; try again`,
      );
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
/**
 * observe for a target an interrupted uninstall names: a hard link to another
 * file is neither its restore nor its removal, while the restored file itself
 * is refused until its other links are gone.
 */
function observeLinked(path: string, restored?: FileIdentity | null): Observed {
  try {
    return observe(path, true);
  } catch (error) {
    if (
      error instanceof RuntimeError &&
      error.code === "UNSAFE_FILE" &&
      !sameFile(identity(path), restored ?? null)
    )
      return { kind: "other" };
    throw error;
  }
}
/** The identity of the real directory at path, or null when nothing is there. */
function presentDirectory(path: string): DirectoryIdentity | null {
  try {
    return directoryIdentity(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
/** Refuses unless path is still that directory, or still absent for null. */
function assertDirectory(path: string, recorded: DirectoryIdentity | null): void {
  if (recorded) directoryIdentity(path, recorded);
  else if (presentDirectory(path))
    throw new RuntimeError(
      "SYMLINK_FORBIDDEN",
      `${path} appeared while Skillplane was using it; nothing was changed there`,
    );
}
/** Refuses unless path is still that file with those bytes, or absent for null. */
function assertFile(
  path: string,
  digest: string | null,
  file: FileIdentity | null,
  retryReads = false,
): Observed {
  const observed = observe(path, true);
  if (
    digest === null
      ? observed.kind !== "absent"
      : observed.kind !== "file" ||
        observed.digest !== digest ||
        !sameFile(identity(path, retryReads), file)
  )
    throw new RuntimeError("PROJECTION_CHANGED", "Projection changed; try again");
  return observed;
}
/** The revision of the regular file now at path, or null. */
function revisionAt(path: string): FileRevision | null {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() ? fileRevision(stat) : null;
}
/** Checks for replacements and in-place edits without another digest read. */
function assertFileRevision(
  path: string,
  expected: FileRevision | null,
  singleLink = true,
): void {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat && !expected) return;
  if (!stat?.isFile())
    throw new RuntimeError("PROJECTION_CHANGED", "Projection changed; try again");
  if (singleLink) assertSingleLink(stat.nlink, path);
  if (!sameFileRevision(fileRevision(stat), expected))
    throw new RuntimeError("PROJECTION_CHANGED", "Projection changed; try again");
}
interface WrittenFile {
  path: string;
  digest: string | null;
  directory?: DirectoryIdentity;
  file?: FileIdentity | FileRevision | null | undefined;
}
/** Refuses unless path is still the file Skillplane wrote, naming what it found. */
function assertWritten(
  { path, digest, directory, file }: WrittenFile,
  retryReads = false,
): void {
  if (directory) directoryIdentity(dirname(path), directory);
  try {
    assertFile(path, digest, file ?? null, retryReads);
    if (file && "ctimeNs" in file) assertFileRevision(path, file);
  } catch (error) {
    if (retryReads && !confirmedLoss(error)) throw error;
    const found = lstatSync(path, { throwIfNoEntry: false });
    throw new RuntimeError(
      "PROJECTION_CHANGED",
      `${path}, written by Skillplane, ${found ? "was edited or replaced" : "is missing"}; nothing further was changed`,
    );
  }
}
/** The bytes and mode of a regular, singly linked instructions file. */
function readInstruction(path: string): { bytes: Buffer; mode: number } {
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new RuntimeError("UNSAFE_FILE");
  const fd = openInstruction(path, constants.O_RDONLY);
  try {
    return { bytes: readFileSync(fd), mode: fstatSync(fd).mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}
function stateOf(record: InstructionRecord, observed: Observed): InstructionState {
  if (observed.kind === "absent") return "missing";
  if (observed.kind === "other" || observed.digest !== record.digest) return "diverged";
  return "in-sync";
}
function sameArtifact(record: ArtifactIdentity, artifact: ArtifactIdentity): boolean {
  return (
    workspaceKey(record.workspace) === workspaceKey(artifact.workspace) &&
    record.skill.id === artifact.skill.id
  );
}
function writerAlive(journal: { pid: number; startedAt: string }): boolean {
  // Instruction writes are synchronous, so this process has none in flight
  // while it recovers.
  if (journal.pid === process.pid) return false;
  if (Date.now() - Date.parse(journal.startedAt) > JOURNAL_LEASE_MS) return false;
  try {
    process.kill(journal.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
function holdExpired(since: string): boolean {
  return !(Date.now() - Date.parse(since) <= RECOVERY_HOLD_MS);
}
function confirmedLoss(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    (error instanceof RuntimeError &&
      (error.code === "SYMLINK_FORBIDDEN" || error.code === "PROJECTION_CHANGED"))
  );
}
/**
 * Whether check still finds what an interrupted write recorded. Its refusal is
 * thrown until the hold has passed, so the entry waits; after that the answer
 * is false and the entry must end uncommitted. A kept version that became a
 * hard link counts as lost; a failed read never does.
 */
function directoriesKept(since: string, check: () => void): boolean {
  try {
    check();
    return true;
  } catch (error) {
    const linked = error instanceof RuntimeError && error.code === "UNSAFE_FILE";
    if (!(linked || confirmedLoss(error)) || !holdExpired(since)) throw error;
    return false;
  }
}
function writeFileDurably(path: string, bytes: Uint8Array): FileIdentity {
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    const stat = fstatSync(fd, { bigint: true });
    return { dev: String(stat.dev), ino: String(stat.ino) };
  } finally {
    closeSync(fd);
  }
}
/** The bytes of a regular instructions file, refusing links and oversized files. */
function readTarget(path: string): { bytes: Buffer; digest: string; mode: number } {
  const { bytes, mode } = readInstruction(path);
  return { bytes, digest: `sha256:${hash(bytes)}`, mode };
}
/** Where a target's backups live, beside its generations. */
function backupDirectory(path: string, id: string): string {
  return join(dirname(path), ".skillplane-projections", "instructions", id, "backup");
}
/** Records the directory creation time in addition to its device and inode. */
function backupDirectoryIdentity(
  path: string,
  expected: DirectoryIdentity,
): BackupDirectoryIdentity {
  const directory = directoryIdentity(path, expected);
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isDirectory() ||
    !sameFile({ dev: String(stat.dev), ino: String(stat.ino) }, directory)
  )
    throw new RuntimeError("SYMLINK_FORBIDDEN");
  return stat.birthtimeNs > 0n
    ? { ...directory, birthtimeNs: String(stat.birthtimeNs) }
    : directory;
}
/** Removes only the verified copy, even if directory creation time was preserved. */
function removeCopy({ path, digest, directory, file }: InstructionBackup): void {
  if (!directory?.birthtimeNs || !file?.ctimeNs || file.ctimeNs === "0") return;
  try {
    const parent = dirname(path);
    if (backupDirectoryIdentity(parent, directory).birthtimeNs !== directory.birthtimeNs)
      return;
    assertFile(path, digest, file);
    if (backupDirectoryIdentity(parent, directory).birthtimeNs !== directory.birthtimeNs)
      return;
    assertFileRevision(path, file);
    // A file stat can still resolve through a replaced parent symlink.
    if (backupDirectoryIdentity(parent, directory).birthtimeNs !== directory.birthtimeNs)
      return;
    rmSync(path, { force: true });
  } catch {
    // A leftover copy is harmless; the next adopt reuses it.
  }
}
function generationDirectory(path: string, id: string, versionId: string): string {
  return join(
    dirname(path),
    ".skillplane-projections",
    "instructions",
    id,
    encodeURIComponent(versionId),
  );
}
/** Syncs through parent, or through every directory owned by this user. */
function syncDirectoryChain(directory: string, parent?: string): void {
  const uid = process.getuid?.();
  for (let dir = directory; ; dir = dirname(dir)) {
    if (parent === undefined) {
      const stat = lstatSync(dir);
      if (uid === undefined || stat.uid !== uid) return;
      if (!stat.isDirectory()) throw new RuntimeError("SYMLINK_FORBIDDEN");
    }
    syncDirectory(dir);
    if (dir === parent || dir === dirname(dir)) return;
  }
}
/**
 * Makes a rename or unlink in path's directory durable. A directory that no
 * longer exists holds nothing to lose.
 */
function syncParent(path: string): void {
  try {
    syncDirectory(dirname(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
/**
 * Sets the mode of the regular, singly linked file at path and makes it and
 * its bytes durable; expected, when given, must be that file's identity.
 */
function setMode(path: string, mode: number, expected?: FileIdentity | null): void {
  const fd = expected
    ? openInstruction(path, constants.O_RDONLY, expected)
    : openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
/**
 * Whether the journaled write's rename landed: the temp name no longer points
 * to the staged inode and the target does. Matching bytes alone are not proof, since a
 * user may have written the planned content themselves. A failed read throws.
 */
function installed(journal: InstructionJournal): boolean {
  const { file } = journal;
  return (
    !!file &&
    !renameSource(journal.temp, file) &&
    sameFile(identity(journal.record.path, true), file)
  );
}
/** The identity of the regular file at path, or null; retryReads throws failed reads. */
function identity(path: string, retryReads = false): FileIdentity | null {
  try {
    const stat = lstatSync(path, { bigint: true });
    return stat.isFile() ? { dev: String(stat.dev), ino: String(stat.ino) } : null;
  } catch (error) {
    if (retryReads && !confirmedLoss(error)) throw error;
    return null;
  }
}
/** A no-op rename may leave two links. Only its exact staged revision can go. */
function assertLinkedTemp(
  path: string,
  staged: StagedFile,
  linked: NonNullable<StagedFile["linked"]>,
): FileRevision {
  const fd = openInstruction(path, constants.O_RDONLY, staged.file, false);
  try {
    const current = linkedRevision(fstatSync(fd, { bigint: true }));
    // Removing the other name changes ctime. In that case also require the
    // original birth time, a decreased link count and the same data revision.
    const linkRemoved =
      linked.birthtimeNs !== "0" &&
      current.birthtimeNs === linked.birthtimeNs &&
      BigInt(current.links) < BigInt(linked.links) &&
      current.mtimeNs === linked.mtimeNs &&
      current.size === linked.size;
    if (
      (!sameFileRevision(current, linked) && !linkRemoved) ||
      `sha256:${hash(readFileSync(fd))}` !== staged.digest
    )
      throw new RuntimeError("PROJECTION_CHANGED");
    return current;
  } finally {
    closeSync(fd);
  }
}
/**
 * Projects one published instructions artifact into a single user-level file.
 * Targets are regular files replaced by same-directory rename; ownership is
 * the SHA-256 of the bytes last written, so an unmanaged or hand-edited file is
 * never overwritten. The store's write transaction is the projection lock.
 */
export class InstructionProjections {
  constructor(
    readonly store: LocalStore,
    readonly fault?: (point: ProjectionFault) => void,
  ) {}
  static id(path: string): string {
    return `${INSTRUCTIONS_ID_PREFIX}${hash(`instructions\0${resolve(path)}`).slice(0, 32)}`;
  }
  records(): InstructionRecord[] {
    return this.store
      .entries<InstructionRecord>("instruction:")
      .map(([, record]) => record);
  }
  owners(id: string): string[] {
    return this.store.db
      .prepare(
        "SELECT project FROM projection_owner WHERE projection_id=? ORDER BY project",
      )
      .all(id)
      .map((row) => String(row.project));
  }
  /** Instruction targets the project currently claims. */
  projectIds(project: string): string[] {
    return this.store.db
      .prepare(
        `SELECT projection_id FROM projection_owner WHERE project=? AND projection_id LIKE '${INSTRUCTIONS_ID_PREFIX}%' ORDER BY projection_id`,
      )
      .all(resolve(project))
      .map((row) => String(row.projection_id));
  }
  private addOwner(id: string, project: string): void {
    this.store.db
      .prepare("INSERT OR IGNORE INTO projection_owner VALUES (?,?)")
      .run(id, resolve(project));
  }
  /** Adds the project's claim once its assert passes, inside the caller's transaction. */
  private claim(id: string, owner: InstructionClaim): void {
    owner.assert();
    this.addOwner(id, owner.project);
  }
  /** Drops the project's claim on targets it no longer configures; files stay. */
  release(project: string, keep: ReadonlySet<string>): void {
    this.store.transaction(() => {
      for (const id of this.projectIds(project))
        if (!keep.has(id))
          this.store.db
            .prepare("DELETE FROM projection_owner WHERE projection_id=? AND project=?")
            .run(id, resolve(project));
    });
  }
  private content(snapshot: Snapshot): Uint8Array {
    if (bundleKind(snapshot.bundle.skill) !== "instructions")
      throw new RuntimeError(
        "PROJECTION_KIND_UNSUPPORTED",
        "Only instructions documents are projected to instruction files",
      );
    validateVersion(snapshot);
    const bytes = snapshot.bundle.files.get(bundleEntrypoint(snapshot.bundle.skill));
    if (!bytes) throw new RuntimeError("BUNDLE_INVALID");
    return bytes;
  }
  /** Whether the target has a record or an adoption, for rollback and uninstall. */
  known(id: string): boolean {
    return (
      this.store.get(`instruction:${id}`) !== undefined ||
      this.adoption(id) !== undefined
    );
  }
  adoption(id: string): InstructionAdoption | undefined {
    return this.store.get<InstructionAdoption>(`${ADOPTION_PREFIX}${id}`);
  }
  /**
   * Whether an unrecorded target may be written with the snapshot: an absent
   * one that was never adopted, or an adopted one, absent or still holding
   * its original bytes, for the adopted artifact once the adopted draft is
   * published.
   */
  private assertAdopted(
    path: string,
    observed: Observed,
    snapshot: Snapshot | undefined,
    published: ReadonlySet<string> | undefined,
  ): void {
    const adoption = this.adoption(InstructionProjections.id(path));
    if (!adoption) {
      if (observed.kind === "absent") return;
      throw new RuntimeError(
        "PROJECTION_COLLISION",
        `Unmanaged instructions file exists: ${path}`,
      );
    }
    if (
      observed.kind !== "absent" &&
      (observed.kind !== "file" || observed.digest !== adoption.original.digest)
    )
      throw new RuntimeError(
        "PROJECTION_DIVERGED",
        `${path} changed after it was adopted; it was not overwritten`,
      );
    const { draft } = adoption;
    if (!draft)
      throw new RuntimeError(
        "ADOPTION_INCOMPLETE",
        `${path} has no imported draft yet; run instructions adopt again to finish importing it`,
      );
    if (!snapshot || !sameArtifact(draft, snapshot))
      throw new RuntimeError(
        "PROJECTION_COLLISION",
        `${path} was adopted for the instructions artifact ${adoption.artifact}`,
      );
    // Published versions form one line, so the snapshot descends from the
    // draft once the draft is published.
    if (snapshot.version.id !== draft.versionId && !published?.has(draft.versionId))
      throw new RuntimeError(
        "ADOPTION_PENDING_REVIEW",
        `Publish the adopted draft ${draft.versionId} of ${adoption.artifact} before syncing ${path}; if it can no longer be published, run instructions adopt again`,
      );
  }
  private assertWritable(
    record: InstructionRecord | undefined,
    observed: Observed,
    path: string,
    snapshot?: Snapshot,
    published?: ReadonlySet<string>,
  ): void {
    if (!record) {
      this.assertAdopted(path, observed, snapshot, published);
      return;
    }
    if (stateOf(record, observed) === "diverged")
      throw new RuntimeError(
        "PROJECTION_DIVERGED",
        `${path} changed after Skillplane wrote it; it was not overwritten`,
      );
  }
  /**
   * The ownership rule for putting an artifact into a recorded target, shared
   * by sync and doctor. Projects that configure the same artifact may advance
   * it; a different artifact needs every other project to have released the
   * target first.
   */
  private ownership(
    record: InstructionRecord,
    artifact: ArtifactIdentity,
    project: string,
  ): "owned" | "replaceable" | "collision" {
    if (sameArtifact(record, artifact)) return "owned";
    return this.owners(record.id).some((owner) => owner !== resolve(project))
      ? "collision"
      : "replaceable";
  }
  private assertReplacementOwner(
    record: InstructionRecord,
    snapshot: Snapshot,
    project: string,
  ): void {
    if (this.ownership(record, snapshot, project) === "collision")
      throw new RuntimeError(
        "PROJECTION_COLLISION",
        `${record.path} is owned by another project's instructions`,
      );
  }
  /** Uninstall marks by target ID, for InstructionPlan.releases. */
  releases(): Map<string, string> {
    return new Map(
      this.store
        .entries<string>(RELEASE_PREFIX)
        .map(([key, mark]) => [key.slice(RELEASE_PREFIX.length), mark]),
    );
  }
  /**
   * Refuses a target an uninstall released after the plan read the project's
   * configuration, or whose removal from it is still queued.
   */
  private assertPlanned(
    id: string,
    path: string,
    project: string,
    plan: InstructionPlan,
  ): void {
    if (!plan.releases) return;
    if (
      this.store.get(`${RELEASE_PREFIX}${id}`) !== plan.releases.get(id) ||
      this.store.get(`${UNCONFIGURE_PREFIX}${id}:${hash(resolve(project))}`)
    )
      throw new RuntimeError(
        "PROJECTION_CHANGED",
        `${path} was uninstalled after this sync read the configuration; run sync again`,
      );
  }
  private prepare(
    snapshot: Snapshot,
    target: InstructionTarget,
    project: string,
    plan: InstructionPlan,
  ) {
    const bytes = this.content(snapshot);
    const path = instructionPath(target, plan.userHome ?? homedir());
    const id = InstructionProjections.id(path);
    this.assertIdle(id, path);
    this.assertPlanned(id, path, project, plan);
    const old = this.store.get<InstructionRecord>(`instruction:${id}`);
    const digest = `sha256:${hash(bytes)}`;
    const observed = observe(path, true);
    this.assertWritable(old, observed, path, snapshot, plan.published);
    const same =
      old !== undefined &&
      observed.kind === "file" &&
      sameArtifact(old, snapshot) &&
      old.version.id === snapshot.version.id &&
      old.digest === digest;
    if (old && !same) this.assertReplacementOwner(old, snapshot, project);
    return { bytes, path, id, old, digest, same, release: this.releaseMark(id) };
  }
  /** The target's current uninstall mark, or null if it was never released. */
  private releaseMark(id: string): string | null {
    return this.store.get<string>(`${RELEASE_PREFIX}${id}`) ?? null;
  }
  private journals(id?: string): [string, InstructionJournal][] {
    const suffix = id === undefined ? "" : `${id}:`;
    return [JOURNAL_PREFIX, GUARDED_JOURNAL_PREFIX].flatMap((prefix) =>
      this.store.entries<InstructionJournal>(`${prefix}${suffix}`),
    );
  }
  /** Whether a dead writer's journal for this target is still unrecovered. */
  private recoveryPending(id: string): boolean {
    return this.journals(id).some(([, journal]) => !writerAlive(journal));
  }
  /**
   * Refuses while any write to the target may still land: a live writer's
   * journal, including one whose commit failed after its rename, or a dead
   * writer's unrecovered one. An uninstall that went ahead would release a
   * target such a write could then establish again.
   */
  private assertUnwritten(id: string, path: string): void {
    const journals = this.journals(id);
    if (journals.some(([, journal]) => !writerAlive(journal)))
      throw new RuntimeError(
        "RECOVERY_PENDING",
        `An interrupted write to ${path} could not be recovered yet; the next run retries it`,
      );
    if (journals.length > 0)
      throw new RuntimeError(
        "PROJECTION_BUSY",
        `A write to ${path} is in progress or awaits recovery once its process stops; try again then`,
      );
  }
  /** Raises the error sync would raise, without writing anything. */
  check(
    snapshot: Snapshot,
    target: InstructionTarget,
    project: string,
    plan: InstructionPlan = {},
  ): void {
    safeDirectory(dirname(instructionPath(target, plan.userHome ?? homedir())), false);
    // Under the lock, a concurrent writer's renamed but uncommitted file is
    // never mistaken for an unmanaged one.
    this.store.transaction(() => {
      const { path, id, same } = this.prepare(snapshot, target, project, plan);
      if (same) return;
      const directory = safeDirectory(
        generationDirectory(path, id, snapshot.version.id),
        false,
      );
      const generation = join(directory, bundleEntrypoint(snapshot.bundle.skill));
      const existing = lstatSync(generation, { throwIfNoEntry: false });
      if (existing?.isFile()) assertSingleLink(existing.nlink, generation);
      // As in writeAtomic, existsSync leaves out a symlink whose target is missing.
      else if (existing && existsSync(generation))
        throw new RuntimeError(
          "UNSAFE_FILE",
          `${generation} is not a regular file; move it away and run sync again`,
        );
    });
  }
  sync(
    snapshot: Snapshot,
    target: InstructionTarget,
    project: string,
    plan: InstructionPlan = {},
  ): InstructionRecord {
    const { bytes, path, id, old, digest, same, release } = this.store.transaction(() =>
      this.prepare(snapshot, target, project, plan),
    );
    const parent = safeDirectory(dirname(path));
    // Every write below acts on this directory and refuses once its path
    // names another one.
    const directory = directoryIdentity(parent);
    // Every commit that claims the target for this plan checks its release
    // fence first, so an uninstall since the plan is never undone by a claim.
    const owner: InstructionClaim = {
      project,
      assert: () => this.assertPlanned(id, path, project, plan),
    };
    const matches = (record: InstructionRecord): boolean =>
      sameArtifact(record, snapshot) &&
      record.version.id === snapshot.version.id &&
      record.digest === digest &&
      stateOf(record, observe(path, true)) === "in-sync";
    if (old && same)
      return this.store.transaction(() => {
        this.assertUninstalling(id, path);
        const current = this.store.get<InstructionRecord>(`instruction:${id}`);
        if (current?.eventId === old.eventId)
          this.assertWritable(current, observe(path, true), path);
        if (current?.eventId !== old.eventId || !matches(current))
          throw new RuntimeError(
            "PROJECTION_CHANGED",
            "Projection changed; run sync again",
          );
        this.claim(id, owner);
        return current;
      });
    this.fault?.("before-write");
    directoryIdentity(parent, directory);
    const generations = safeDirectory(generationDirectory(path, id, snapshot.version.id));
    // A swap of the target's directory or of any directory down to this one
    // changes what this path names.
    const kept = directoryIdentity(generations);
    this.fault?.("before-generation");
    const generation = join(generations, bundleEntrypoint(snapshot.bundle.skill));
    const generationsUnchanged = () => {
      directoryIdentity(parent, directory);
      directoryIdentity(generations, kept);
    };
    generationsUnchanged();
    const staged = observe(generation, true);
    if (staged.kind !== "file" || staged.digest !== digest)
      this.withCopyTemp(generations, kept, (temp) =>
        writeAtomic(generation, bytes, { temp, check: generationsUnchanged }),
      );
    // A previous attempt may have staged the copy without syncing its ancestors.
    generationsUnchanged();
    syncDirectoryChain(generations, parent);
    generationsUnchanged();
    const record: InstructionRecord = {
      formatVersion: 1,
      kind: "instructions",
      id,
      eventId: randomUUID(),
      installationId: requireValue(this.store.get<string>("installation")),
      project: resolve(project),
      adapter: target.adapter,
      artifact: target.artifact,
      path,
      generation,
      workspace: snapshot.workspace,
      skill: snapshot.skill,
      version: snapshot.version,
      bundleDigest: snapshot.bundle.digest,
      digest,
      synchronizedAt: new Date().toISOString(),
    };
    return this.write({
      record,
      bytes,
      basis: old,
      release,
      directory,
      generationDirectory: kept,
      owner,
      // Another lock holder committed first. Its result stands when it is the
      // same version; anything else needs a fresh plan.
      concurrent: matches,
      guard: (current, observed) => {
        owner.assert();
        this.assertWritable(current, observed, path, snapshot, plan.published);
        if (current) this.assertReplacementOwner(current, snapshot, project);
      },
    });
  }
  /**
   * Replaces the target with bytes by a journaled same-directory rename and
   * commits record in the same lock hold. guard runs under the lock before the
   * rename and throws to refuse it; a write whose basis is no longer current
   * returns the concurrent record when concurrent accepts it, else fails.
   * Either way owner, when given, is claimed only if its assert passes in
   * that commit.
   */
  private write(input: {
    record: InstructionRecord;
    bytes: Uint8Array;
    basis: InstructionRecord | undefined;
    /** The target's uninstall mark when the basis was read. */
    release: string | null;
    /** The target's directory when it was checked; every step re-checks it. */
    directory?: DirectoryIdentity;
    generationDirectory?: DirectoryIdentity;
    owner?: InstructionClaim;
    concurrent: (current: InstructionRecord) => boolean;
    guard: (current: InstructionRecord | undefined, observed: Observed) => void;
    /** Rollback rechecks the files it planned after the last fault point. */
    beforeRename?: () => void;
  }): InstructionRecord {
    const { record, bytes, owner, directory, generationDirectory } = input;
    const { id, path } = record;
    const parent = dirname(path);
    const unchanged = () => {
      if (directory) directoryIdentity(parent, directory);
    };
    const checkGeneration = () => {
      if (generationDirectory)
        directoryIdentity(dirname(record.generation), generationDirectory);
    };
    const journalPrefix = directory ? GUARDED_JOURNAL_PREFIX : JOURNAL_PREFIX;
    const journalKey = `${journalPrefix}${id}:${record.eventId}`;
    const cleanupKey = `${directory ? GUARDED_CLEANUP_PREFIX : CLEANUP_PREFIX}${id}:${record.eventId}`;
    const temp = join(parent, `.skillplane-instructions-${record.eventId}`);
    // Set once the target may be replaced. Until then nothing reached the
    // target, so the journal and temp file go; after it they stay for
    // recover(), which needs the temp file's absence as proof of the rename.
    const progress = { renaming: false, foreign: false };
    const prepared: WrittenFile = { path: temp, digest: record.digest };
    let failedRename: InstructionCleanup["staged"];
    let result: InstructionRecord;
    unchanged();
    syncDirectoryChain(dirname(parent));
    unchanged();
    try {
      // The journal is committed before the temp file exists, so recover()
      // can always find and remove a temp file a crash left behind. It names
      // the temp file's inode only once that file is staged and durable,
      // before the lock, so a crash between rename and commit can be completed
      // by recover(); the journal is deleted in the same commit as the record.
      const journal: InstructionJournal = {
        record,
        basis: input.basis?.eventId ?? null,
        temp,
        ...(directory && { directory }),
        ...(generationDirectory && { generationDirectory }),
        owner: owner ? resolve(owner.project) : null,
        release: input.release,
        pid: process.pid,
        startedAt: record.synchronizedAt,
      };
      this.store.set(journalKey, journal);
      unchanged();
      journal.file = prepared.file = writeFileDurably(temp, bytes);
      this.fault?.("after-stage");
      this.store.set(journalKey, journal);
      result = this.store.transaction(() => {
        // An uninstall in flight owns the target until it commits or is dropped.
        this.assertUninstalling(id, path);
        unchanged();
        const current = this.store.get<InstructionRecord>(`instruction:${id}`);
        if ((current?.eventId ?? null) !== journal.basis) {
          if (!current || !input.concurrent(current))
            throw new RuntimeError(
              "PROJECTION_CHANGED",
              "Projection changed; run sync again",
            );
          if (owner) this.claim(id, owner);
          this.retire(journalKey, cleanupKey, temp, directory, {
            file: requireValue(journal.file),
            digest: record.digest,
          });
          return current;
        }
        const observed = observe(path, directory !== undefined);
        input.guard(current, observed);
        unchanged();
        assertWritten(prepared);
        if (observed.kind === "file" && observed.mode !== 0o600)
          setMode(temp, observed.mode, directory ? journal.file : undefined);
        progress.renaming = true;
        this.fault?.("before-swap");
        // A refusal here leaves the target as it was, so the write's own
        // cleanup runs as for any refusal before the rename.
        try {
          unchanged();
          // A temp file that is no longer the one written is never removed.
          progress.foreign = true;
          assertWritten(prepared);
          progress.foreign = false;
          unchanged();
          checkGeneration();
          input.beforeRename?.();
        } catch (error) {
          progress.renaming = false;
          throw error;
        }
        renameSync(temp, path);
        const file = requireValue(prepared.file);
        const source = renameSource(temp, file);
        if (source) {
          unchanged();
          progress.renaming = false;
          failedRename = { file, digest: record.digest, linked: linkedRevision(source) };
          throw new RuntimeError("UNSAFE_FILE");
        }
        afterFileReplacement(path, () => {
          this.fault?.("after-rename");
          syncDirectory(parent);
          this.fault?.("after-swap");
          unchanged();
          checkGeneration();
        });
        if (current) this.archive(current);
        this.store.set(`instruction:${id}`, record);
        if (owner) this.claim(id, owner);
        this.store.delete(journalKey);
        return record;
      });
    } catch (error) {
      if (!progress.renaming) {
        // Cleanup failures never replace the original error. A journal left
        // behind is rolled back by recover(), as is a cleanup entry.
        const staged = failedRename ??
          (prepared.file ? { file: prepared.file, digest: record.digest } : undefined);
        try {
          this.store.transaction(() => {
            if (progress.foreign) this.store.delete(journalKey);
            else this.retire(journalKey, cleanupKey, temp, directory, staged);
          });
        } catch {
          if (directory) {
            try {
              this.store.transaction(() => {
                const journal = this.store.get<InstructionJournal>(journalKey);
                if (!journal) return;
                if (staged) journal.cleanup = staged;
                delete journal.file;
                this.store.set(journalKey, journal);
              });
            } catch {
              // Recovery still needs the temp name to tell whether it can commit.
              throw error;
            }
          }
        }
        try {
          if (!progress.foreign)
            this.discard(
              cleanupKey,
              temp,
              directory,
              failedRename ? undefined : prepared,
              failedRename,
            );
        } catch (found) {
          if (found instanceof RuntimeError) throw found;
          // recover() removes the temp file its cleanup entry names.
        }
      }
      throw error;
    }
    // A renamed temp file is already gone and left no cleanup entry; a write
    // that lost the lock to the same version left both. The record is
    // committed either way, so a failed unlink is left to recover().
    if (!progress.renaming) this.discard(cleanupKey, temp, directory, prepared);
    return result;
  }
  /**
   * Replaces a journal whose write will not be committed with a cleanup entry
   * naming its temp file, inside the caller's transaction. The temp file is
   * then always named by durable state until it is unlinked, and a cleanup
   * entry can never establish ownership.
   */
  private retire(
    journalKey: string,
    cleanupKey: string,
    temp: string,
    directory?: DirectoryIdentity,
    staged?: InstructionCleanup["staged"],
  ): void {
    this.store.set(cleanupKey, {
      temp,
      ...(directory && { directory }),
      ...(staged && { staged }),
      retiredAt: new Date().toISOString(),
    } satisfies InstructionCleanup);
    this.store.delete(journalKey);
  }
  /**
   * Keeps a cleanup entry whose temp file could not be removed. The hold counts
   * from retirement. Once it passes, a missing or replaced directory retires
   * the entry and leaves the temp file alone.
   */
  private keepCleanup(cleanupKey: string, directoryAway: boolean): void {
    const forgotten = ({ retiredAt }: InstructionCleanup) =>
      retiredAt !== undefined && directoryAway && holdExpired(retiredAt);
    try {
      const found = this.store.get<InstructionCleanup>(cleanupKey);
      // Most passes change nothing and need no write lock.
      if (!found || (found.retiredAt && !forgotten(found))) return;
      this.store.transaction(() => {
        const entry = this.store.get<InstructionCleanup>(cleanupKey);
        if (!entry) return;
        if (!entry.retiredAt)
          this.store.set(cleanupKey, { ...entry, retiredAt: new Date().toISOString() });
        else if (forgotten(entry)) this.store.delete(cleanupKey);
      });
    } catch {
      // The entry stays as it was; the next recover() updates it.
    }
  }
  /** Keeps a replaced generation for rollback, inside the caller's transaction. */
  private archive(record: InstructionRecord): void {
    const prefix = `instruction-history:${record.id}:`;
    const sequence = Math.max(
      -1,
      ...this.store
        .entries<InstructionHistory>(prefix)
        .map(([, value]) => value.sequence ?? -1),
    );
    this.store.set(`${prefix}${record.eventId}`, { ...record, sequence: sequence + 1 });
  }
  /**
   * Unlinks a retired temp file, then forgets it. An unlink that fails keeps
   * the cleanup entry for the next recover() and never fails the caller: the
   * entry is not project-scoped, so throwing would stop every sync, resolve
   * and doctor that shares the store. A replaced file is left alone. A linked
   * staged file whose revision is uncertain keeps its entry for retry.
   */
  private discard(
    cleanupKey: string,
    temp: string,
    directory?: DirectoryIdentity,
    prepared?: WrittenFile,
    staged?: InstructionCleanup["staged"],
  ): void {
    this.fault?.("before-discard");
    let directoryAway = true;
    try {
      // A directory swapped since the temp file was staged no longer holds
      // it; the entry waits for the directory to come back. Without a recorded
      // one, every directory on the path must at least be a real one.
      const parent = dirname(temp);
      const found = directoryIdentity(parent, directory);
      if (!directory) {
        // A legacy entry cannot prove the file is ours, even in a real directory.
        if (lstatSync(temp, { throwIfNoEntry: false }))
          this.keepCleanup(cleanupKey, true);
        else this.store.delete(cleanupKey);
        return;
      }
      directoryAway = false;
      if (prepared?.file && lstatSync(temp, { throwIfNoEntry: false }))
        assertWritten(prepared);
      if (staged?.linked) {
        let revision: FileRevision | null;
        directoryAway = true;
        try {
          revision = renameSource(temp, staged.file)
            ? assertLinkedTemp(temp, staged, staged.linked)
            : null;
        } finally {
          directoryIdentity(parent, found);
          directoryAway = false;
        }
        if (!revision) {
          this.store.delete(cleanupKey);
          return;
        }
        assertFileRevision(temp, revision, false);
      } else if (staged) {
        const revision = revisionAt(temp);
        directoryAway = true;
        try {
          if (staged.digest !== undefined)
            assertWritten({ path: temp, file: staged.file, digest: staged.digest }, true);
          else if (!sameFile(revision, staged.file))
            throw new RuntimeError("PROJECTION_CHANGED");
        } finally {
          directoryIdentity(parent, found);
          directoryAway = false;
        }
        // The name can change while the directory is being checked.
        assertFileRevision(temp, revision);
      }
      rmSync(temp, { force: true });
    } catch (error) {
      if (staged?.linked || !(error instanceof RuntimeError) || error.code !== "PROJECTION_CHANGED") {
        this.keepCleanup(cleanupKey, directoryAway && confirmedLoss(error));
        return;
      }
      // A consumed or replaced staged file needs no further cleanup.
      this.store.delete(cleanupKey);
      if (!staged) throw error;
      return;
    }
    this.store.delete(cleanupKey);
  }
  /** Reserves a temp name durably before staging a checked copy. */
  private withCopyTemp<T>(
    parent: string,
    directory: DirectoryIdentity,
    write: (temp: AtomicWriteTemp) => T,
  ): T {
    const nonce = randomUUID();
    const key = `${GUARDED_CLEANUP_PREFIX}${nonce}`;
    const temp: AtomicWriteTemp = {
      path: join(parent, `.skillplane-write-${nonce}`),
      pending: false,
    };
    const cleanup = { temp: temp.path, directory };
    this.store.set(key, {
      ...cleanup,
      writer: { pid: process.pid, startedAt: new Date().toISOString() },
    } satisfies InstructionCleanup);
    try {
      return write(temp);
    } finally {
      try {
        if (!temp.pending) this.store.delete(key);
        else {
          this.store.set(key, {
            ...cleanup,
            ...(temp.staged && { staged: temp.staged }),
            retiredAt: new Date().toISOString(),
          } satisfies InstructionCleanup);
          this.discard(key, temp.path, directory, undefined, temp.staged);
        }
      } catch {
        // Recovery retries cleanup once this writer is no longer active.
      }
    }
  }
  /** Reserves the copy's temp name before the transaction that saves it. */
  private withBackupTemp<T>(
    path: string,
    id: string,
    parent: DirectoryIdentity,
    save: (guard: BackupWrite) => T,
  ): T {
    directoryIdentity(dirname(path), parent);
    const backups = safeDirectory(backupDirectory(path, id));
    const directory = directoryIdentity(backups);
    const check = () => {
      directoryIdentity(dirname(path), parent);
      directoryIdentity(backups, directory);
    };
    check();
    return this.withCopyTemp(backups, directory, (temp) =>
      save({ temp, check, directory }),
    );
  }
  /**
   * Copies bytes into the target's backup directory under their digest, once.
   * Called under the lock; the copy is durable before any caller records it or
   * replaces the target.
   */
  private backup(
    path: string,
    file: { bytes: Uint8Array; digest: string; mode: number },
    guard: BackupWrite,
    recorded?: InstructionBackup,
  ): InstructionBackup & { directory: BackupDirectoryIdentity; file: FileRevision } {
    const directory = dirname(guard.temp.path);
    this.fault?.("before-backup");
    guard.check();
    const name = join(directory, file.digest.slice(7));
    const at =
      recorded && lstatSync(recorded.path, { bigint: true, throwIfNoEntry: false });
    const own =
      at?.isFile() === true && sameFileRevision(fileRevision(at), recorded?.file);
    // A recorded name is used again only for its own copy, or once that is lost.
    let copy = recorded && (own || !at) ? recorded.path : name;
    const existing = observe(copy, true);
    const matches =
      existing.kind === "file" &&
      existing.digest === file.digest &&
      (own || copy === name);
    // An edited copy stays as it is; this one gets a name nothing else has.
    if (existing.kind === "file" && !matches)
      for (let n = 1; lstatSync(copy, { throwIfNoEntry: false }); n++)
        copy = `${name}-${String(n)}`;
    if (!matches) writeAtomic(copy, file.bytes, guard);
    const saved = fileRevision(lstatSync(copy, { bigint: true }));
    // Every entry from the target's directory down to the copy, created now or
    // by a run that stopped before syncing them, survives a crash.
    syncDirectoryChain(directory, dirname(path));
    // Also check a copy that was already there, or a swap during durability.
    guard.check();
    assertWritten({ path: copy, digest: file.digest, file: saved });
    return {
      path: copy,
      digest: file.digest,
      mode: file.mode,
      createdAt: new Date().toISOString(),
      directory: backupDirectoryIdentity(directory, guard.directory),
      file: saved,
    };
  }
  /** Reads a candidate for import validation using the same checks as adopt(). */
  readForAdoption(path: string): Buffer {
    const parent = directoryIdentity(dirname(path));
    const { bytes } = readInstruction(path);
    directoryIdentity(dirname(path), parent);
    return bytes;
  }
  /**
   * Backs up an unmanaged instructions file and records its adoption for the
   * artifact. A re-run for the same bytes and artifact returns the recorded
   * adoption without a second backup; the file itself is never changed.
   */
  adopt(input: {
    path: string;
    project: string;
    artifact: string;
    /** The digest of the bytes the caller validated, or null when it read none. */
    validated: string | null;
  }): {
    adoption: InstructionAdoption;
    bytes: Uint8Array;
    /** Whether this call recorded the adoption, rather than a run before it. */
    created: boolean;
  } {
    const path = resolve(input.path);
    const id = InstructionProjections.id(path);
    safeDirectory(dirname(path), false);
    const prepare = () => {
      this.assertIdle(id, path);
      if (this.store.get(`instruction:${id}`))
        throw new RuntimeError(
          "INSTRUCTIONS_MANAGED",
          `${path} is already managed by Skillplane`,
        );
      let parent: DirectoryIdentity;
      try {
        parent = directoryIdentity(dirname(path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          throw new RuntimeError(
            "INSTRUCTIONS_FILE_NOT_FOUND",
            `${path} does not exist`,
          );
        throw error;
      }
      const observed = observe(path, true);
      if (observed.kind === "absent")
        throw new RuntimeError("INSTRUCTIONS_FILE_NOT_FOUND", `${path} does not exist`);
      if (observed.kind !== "file") throw new RuntimeError("UNSAFE_FILE");
      if (observed.digest === null)
        throw new RuntimeError(
          "INSTRUCTIONS_INVALID",
          `${path} exceeds the instructions import size limit`,
        );
      const file = readTarget(path);
      // The bytes came from the checked directory, not one swapped in.
      directoryIdentity(dirname(path), parent);
      if (file.digest !== input.validated)
        throw new RuntimeError(
          "PROJECTION_CHANGED",
          `${path} changed while it was being adopted; run instructions adopt again`,
        );
      const prior = this.adoption(id);
      if (prior) {
        if (prior.original.digest !== file.digest)
          throw new RuntimeError(
            "PROJECTION_DIVERGED",
            `${path} changed after it was adopted; uninstall ${id} restores the adopted original`,
          );
        if (
          prior.artifact !== input.artifact ||
          prior.project !== resolve(input.project)
        )
          throw new RuntimeError(
            "PROJECTION_COLLISION",
            `${path} was adopted for the instructions artifact ${prior.artifact}`,
          );
      }
      return { parent, file, prior };
    };
    const { parent } = this.store.transaction(prepare);
    return this.withBackupTemp(path, id, parent, (guard) =>
      this.store.transaction(() => {
        guard.check();
        const { file, prior } = prepare();
        const original = this.backup(path, file, guard, prior?.original);
        if (prior) {
          if (
            sameFile(prior.original.directory ?? null, original.directory) &&
            prior.original.directory?.birthtimeNs === original.directory.birthtimeNs &&
            sameFileRevision(original.file, prior.original.file)
          )
            return { adoption: prior, bytes: file.bytes, created: false };
          // The copy was verified in this directory. Keep the rest of the
          // existing record, including the saved mode and draft identity.
          const adoption = {
            ...prior,
            original: {
              ...prior.original,
              path: original.path,
              directory: original.directory,
              file: original.file,
            },
          };
          this.store.set(`${ADOPTION_PREFIX}${id}`, adoption);
          return { adoption, bytes: file.bytes, created: false };
        }
        const adoption: InstructionAdoption = {
          formatVersion: 1,
          id,
          project: resolve(input.project),
          path,
          artifact: input.artifact,
          nonce: randomUUID(),
          original,
        };
        this.store.set(`${ADOPTION_PREFIX}${id}`, adoption);
        return { adoption, bytes: file.bytes, created: true };
      }),
    );
  }
  /**
   * Undoes an adoption whose draft import failed, when it is still the one
   * this run recorded and has no draft: its record and backup copy go and the
   * file, never changed, stays the user's.
   */
  discardAdoption(adoption: InstructionAdoption): void {
    this.store.transaction(() => {
      const current = this.adoption(adoption.id);
      if (current?.nonce !== adoption.nonce || current.draft) return;
      this.store.delete(`${ADOPTION_PREFIX}${adoption.id}`);
      removeCopy(current.original);
    });
  }
  /** The adoption of a target sync has not taken over yet. */
  pendingAdoption(id: string): InstructionAdoption | undefined {
    return this.store.get(`instruction:${id}`) ? undefined : this.adoption(id);
  }
  /**
   * Refuses a pending adoption whose file was hand-edited, as sync refuses
   * before taking one over: under the lock, the file must be absent or still
   * hold the adopted original, whether or not anything can take it over yet.
   */
  assertPendingIntact(id: string): void {
    this.store.transaction(() => {
      const adoption = this.pendingAdoption(id);
      if (!adoption) return;
      this.assertIdle(id, adoption.path);
      const observed = observe(adoption.path, true);
      if (
        observed.kind !== "absent" &&
        (observed.kind !== "file" || observed.digest !== adoption.original.digest)
      )
        throw new RuntimeError(
          "PROJECTION_DIVERGED",
          `${adoption.path} changed after it was adopted; it was not overwritten`,
        );
    });
  }
  /**
   * Records the imported draft of the adoption nonce names. The first record
   * stands unless it is the replaced draft, one that can no longer be
   * published.
   */
  recordDraft(
    id: string,
    nonce: string,
    draft: NonNullable<InstructionAdoption["draft"]>,
    replaced?: string,
  ): InstructionAdoption {
    return this.store.transaction(() => {
      const adoption = this.adoption(id);
      if (adoption?.nonce !== nonce)
        throw new RuntimeError(
          "PROJECTION_CHANGED",
          "The adoption was uninstalled while its draft was imported; run instructions adopt again",
        );
      if (adoption.draft && adoption.draft.versionId !== replaced) return adoption;
      const recorded = { ...adoption, draft };
      this.store.set(`${ADOPTION_PREFIX}${id}`, recorded);
      return recorded;
    });
  }
  /** Refuses while an interrupted write or uninstall of the target is unrecovered. */
  private assertIdle(id: string, path: string): void {
    if (this.recoveryPending(id))
      throw new RuntimeError(
        "RECOVERY_PENDING",
        `An interrupted write to ${path} could not be recovered yet; the next run retries it`,
      );
    this.assertUninstalling(id, path);
  }
  /** Refuses while an uninstall of the target is in flight or unconfirmed. */
  private assertUninstalling(id: string, path: string): void {
    const marker = this.store.get<InstructionUninstall>(`${UNINSTALL_PREFIX}${id}`);
    if (marker)
      throw new RuntimeError(
        "PROJECTION_BUSY",
        this.unconfirmed(marker)
          ? `An earlier uninstall of ${path} could not be confirmed; run uninstall again for ${id}`
          : `${path} is being uninstalled`,
      );
  }
  /**
   * Whether the marker's stopped writer recorded no directory. Nothing proves
   * where it ran, so only the checks of a new uninstall can complete it.
   */
  private unconfirmed(marker: InstructionUninstall): boolean {
    return marker.directory === undefined && !writerAlive(marker);
  }
  /**
   * Restores the target's previous generation by the same journaled rename
   * sync uses. A hand-edited target is refused unless force, which first
   * backs the edited file up. The next sync applies the latest published
   * version again.
   */
  rollback(
    id: string,
    force = false,
  ): { record: InstructionRecord; backup: InstructionBackup | null } {
    const planned = this.store.transaction(() => {
      const current = this.store.get<InstructionRecord>(`instruction:${id}`);
      if (!current) throw new RuntimeError("PROJECTION_NOT_FOUND");
      this.assertIdle(id, current.path);
      // The latest generation by commit order that the current one differs
      // from: another artifact or version counts even with the same bytes,
      // while a rewrite of the current one, as after its file was deleted,
      // does not. Entries kept before the order was recorded come after, by time.
      const latest = this.store
        .entries<InstructionHistory>(`instruction-history:${id}:`)
        .map(([, value]) => value)
        .filter(
          (value) =>
            !sameArtifact(value, current) ||
            value.version.id !== current.version.id ||
            value.digest !== current.digest,
        )
        .sort(
          (a, b) =>
            (b.sequence ?? -1) - (a.sequence ?? -1) ||
            b.synchronizedAt.localeCompare(a.synchronizedAt),
        )[0];
      if (!latest) throw new RuntimeError("ROLLBACK_UNAVAILABLE");
      const previous: InstructionHistory = { ...latest };
      delete previous.sequence;
      this.assertRollbackOwner(current, previous);
      const kept = dirname(previous.generation);
      const generationDirectory = presentDirectory(kept);
      const generationStat = generationDirectory
        ? lstatSync(previous.generation, { bigint: true, throwIfNoEntry: false })
        : undefined;
      const generationFile = generationStat?.isFile()
        ? fileRevision(generationStat)
        : null;
      const staged = generationDirectory ? observe(previous.generation, true) : null;
      if (
        !generationDirectory ||
        staged?.kind !== "file" ||
        staged.digest !== previous.digest
      )
        throw new RuntimeError(
          "PROJECTION_DIVERGED",
          `The kept copy of version ${previous.version.id} changed`,
        );
      const generation = readTarget(previous.generation);
      directoryIdentity(kept, generationDirectory);
      if (generation.digest !== previous.digest || !generationFile)
        throw new RuntimeError("PROJECTION_DIVERGED");
      assertFileRevision(previous.generation, generationFile);
      const parent = dirname(current.path);
      const directory = directoryIdentity(parent);
      const targetStat = lstatSync(current.path, { bigint: true, throwIfNoEntry: false });
      const file = targetStat?.isFile() ? fileRevision(targetStat) : null;
      const observed = observe(current.path, true);
      const edited = this.assertEdit(current, observed, force);
      if (observed.kind === "file" && observed.digest === null)
        throw new RuntimeError("UNSAFE_FILE");
      directoryIdentity(parent, directory);
      return {
        current,
        previous,
        bytes: generation.bytes,
        release: this.releaseMark(id),
        directory,
        generationDirectory,
        generationFile,
        file,
        digest: observed.kind === "file" ? observed.digest : null,
        edited,
      };
    });
    const { current, previous, directory, generationDirectory, generationFile } =
      planned;
    const save = (guard?: BackupWrite) => {
      let backup: InstructionBackup | null = null;
      const record = this.write({
        record: {
          ...previous,
          eventId: randomUUID(),
          installationId: requireValue(this.store.get<string>("installation")),
          project: current.project,
          synchronizedAt: new Date().toISOString(),
        },
        bytes: planned.bytes,
        basis: current,
        release: planned.release,
        directory,
        generationDirectory,
        concurrent: () => false,
        guard: (latest) => {
          // A project may have claimed the target since the plan.
          if (latest) this.assertRollbackOwner(latest, previous);
          assertFile(current.path, planned.digest, planned.file);
          if (guard) {
            guard.check();
            const file = readTarget(current.path);
            if (file.digest !== planned.digest)
              throw new RuntimeError(
                "PROJECTION_CHANGED",
                "Projection changed; try again",
              );
            backup = this.backup(current.path, file, guard);
          }
        },
        beforeRename: () => {
          if (backup) assertWritten(backup);
          // write has checked both directories. Compare against the file
          // revisions captured before reading either file's bytes.
          assertFileRevision(current.path, planned.file);
          assertFileRevision(previous.generation, generationFile);
          // An edit during the kept-file check would otherwise be overwritten.
          assertFileRevision(current.path, planned.file);
        },
      });
      return { record, backup };
    };
    return planned.edited
      ? this.withBackupTemp(current.path, id, directory, save)
      : save();
  }
  /**
   * Another project's claim blocks a rollback to a different artifact, which
   * would put that artifact into the file it configures.
   */
  private assertRollbackOwner(
    current: InstructionRecord,
    previous: InstructionRecord,
  ): void {
    if (
      !sameArtifact(previous, current) &&
      this.owners(current.id).some((owner) => owner !== current.project)
    )
      throw new RuntimeError(
        "PROJECTION_SHARED",
        "Another project configures this target for its current artifact",
      );
  }
  /** Refuses an uninstall of a target more than one project claims. */
  private assertUnshared(id: string): void {
    if (this.owners(id).length > 1)
      throw new RuntimeError(
        "PROJECTION_SHARED",
        "Remove this target from each project's configuration first",
      );
  }
  /**
   * Whether the target was hand-edited, refusing unless force. A target that
   * is not a regular file is refused even with force.
   */
  private assertEdit(
    record: InstructionRecord,
    observed: Observed,
    force: boolean,
  ): boolean {
    if (stateOf(record, observed) !== "diverged") return false;
    if (!force || observed.kind !== "file")
      throw new RuntimeError(
        "PROJECTION_DIVERGED",
        `${record.path} changed after Skillplane wrote it${force ? " and is not a regular file" : "; --force backs it up first"}`,
      );
    return true;
  }
  /**
   * Restores an adopted target's original bytes, or removes a target
   * Skillplane created, and clears its projection state. A hand-edited target
   * is refused unless force, which first backs the edited file up. A target
   * that already holds the original bytes gets its saved mode back.
   */
  uninstall(
    id: string,
    force = false,
  ): { restored: InstructionBackup | null; backup: InstructionBackup | null } {
    // Checked and backed up before the marker commits, so the file a marker
    // names is installed only by an uninstall that passed its checks.
    const prepare = (target?: {
      path: string;
      directory: DirectoryIdentity | null;
      file: FileIdentity | null;
      digest: string;
    }) => {
      const record = this.store.get<InstructionRecord>(`instruction:${id}`);
      const adoption = this.adoption(id);
      if (!record && !adoption) throw new RuntimeError("PROJECTION_NOT_FOUND");
      const path = record?.path ?? requireValue(adoption).path;
      if (target && target.path !== path)
        throw new RuntimeError("PROJECTION_CHANGED", "Projection changed; try again");
      const prior = this.store.get<InstructionUninstall>(`${UNINSTALL_PREFIX}${id}`);
      if (prior && !this.unconfirmed(prior)) this.assertUninstalling(id, path);
      this.assertUnwritten(id, path);
      this.assertUnshared(id);
      const parent = dirname(path);
      // Only a restore needs the directory; a removal never creates it.
      if (!target) safeDirectory(parent, adoption !== undefined);
      // Every step below acts on this directory and refuses once its path
      // names another one.
      const directory = target ? target.directory : presentDirectory(parent);
      if (adoption && !directory)
        throw new RuntimeError(
          "PROJECTION_CHANGED",
          `${parent} was removed while Skillplane was using it; try again`,
        );
      const observed = target
        ? assertFile(path, target.digest, target.file)
        : observe(path, true);
      const file = target ? target.file : identity(path);
      // Divergence is decided by what Skillplane last wrote, or for a target
      // never synced by the adopted bytes, never by whether the file already
      // holds the original: a managed file hand-edited back to it is edited.
      const holdsOriginal =
        adoption !== undefined &&
        observed.kind === "file" &&
        observed.digest === adoption.original.digest;
      // The file an unconfirmed uninstall restored is not a hand edit.
      const restoredBefore = holdsOriginal && sameFile(file, prior?.file ?? null);
      const edited = record
        ? stateOf(record, observed) === "diverged" && !restoredBefore
        : observed.kind !== "absent" && !holdsOriginal;
      if (edited && (!force || observed.kind !== "file"))
        throw new RuntimeError(
          "PROJECTION_DIVERGED",
          `${path} changed after Skillplane ${record ? "wrote" : "adopted"} it${force ? " and is not a regular file" : "; --force backs it up first"}`,
        );
      return {
        record,
        adoption,
        path,
        prior,
        directory,
        observed,
        file,
        holdsOriginal,
        edited,
      };
    };
    const mark = (
      checked: ReturnType<typeof prepare>,
      backup: InstructionBackup | null,
    ) => {
      const {
        record,
        adoption,
        path,
        prior,
        directory,
        observed,
        file,
        holdsOriginal,
      } = checked;
      let original: Buffer | null = null;
      if (adoption && !holdsOriginal) {
        original = readInstruction(adoption.original.path).bytes;
        if (`sha256:${hash(original)}` !== adoption.original.digest)
          throw new RuntimeError(
            "BACKUP_INVALID",
            `The backup of ${path} at ${adoption.original.path} changed; nothing was restored`,
          );
        const parent = dirname(path);
        assertDirectory(parent, directory);
        syncDirectoryChain(dirname(parent));
        assertDirectory(parent, directory);
      }
      const marker: InstructionUninstall = {
        id,
        path,
        eventId: record?.eventId ?? null,
        restore: adoption?.original.digest ?? null,
        temp: join(dirname(path), `.skillplane-instructions-${randomUUID()}`),
        pid: process.pid,
        startedAt: new Date().toISOString(),
        observed: observed.kind === "file" ? observed.digest : null,
        // A restore in place keeps the target; a staged one is named once
        // its temp file exists.
        file: holdsOriginal ? requireValue(file) : null,
        keep: prior?.keep === true || backup?.path === adoption?.original.path,
        directory,
        ...(prior && { prior }),
      };
      // Committed before the temp file exists and the target changes, so
      // recover() removes the one and finishes an uninstall whose rename or
      // unlink landed before its commit.
      if (prior && directory) this.abandon({ ...prior, directory });
      this.store.set(`${UNINSTALL_PREFIX}${id}`, marker);
      const restored = adoption?.original ?? null;
      return { marker, backup, original, restored, prior, directory, file };
    };
    const { checked: edited, marked } = this.store.transaction(() => {
      const checked = prepare();
      return checked.edited ? { checked } : { marked: mark(checked, null) };
    });
    const planned = edited
      ? this.withBackupTemp(edited.path, id, requireValue(edited.directory), (guard) =>
          this.store.transaction(() => {
            guard.check();
            const { path, file, observed } = edited;
            if (observed.kind !== "file" || observed.digest === null)
              throw new RuntimeError("UNSAFE_FILE");
            // Store state can change between transactions. The target cannot
            // be chosen again, even if the new state needs no backup.
            const checked = prepare({ ...edited, digest: observed.digest });
            guard.check();
            let backup: InstructionBackup | null = null;
            if (checked.edited) {
              const source = readTarget(path);
              if (source.digest !== observed.digest || !sameFile(identity(path), file))
                throw new RuntimeError(
                  "PROJECTION_CHANGED",
                  "Projection changed; try again",
                );
              backup = this.backup(path, source, guard);
            }
            return mark(checked, backup);
          }),
        )
      : marked;
    const { backup, original, restored, prior, directory, file: checked } = planned;
    let { marker } = planned;
    if (prior && directory)
      this.discard(this.uninstallCleanupKey(prior), prior.temp, directory);
    this.fault?.("after-mark");
    const progress = { replacing: false };
    let failedRename: InstructionCleanup["staged"];
    const unchanged = () => {
      assertDirectory(dirname(marker.path), directory);
    };
    /** Refuses unless the target, too, is still what the checks saw. */
    const targetUnchanged = (): Observed => {
      unchanged();
      return assertFile(marker.path, marker.observed ?? null, checked);
    };
    const prepared = (): WrittenFile => ({
      path: marker.temp,
      digest: marker.restore,
      file: marker.file,
    });
    const replace = (point: ProjectionFault, act: () => void) => {
      progress.replacing = true;
      this.fault?.(point);
      // A refusal here leaves the target as it was, so the uninstall's own
      // cleanup runs as for any refusal before the replacement.
      try {
        if (backup) assertWritten(backup);
        targetUnchanged();
        // The staged file, too, must still be the one that was prepared.
        if (point === "before-swap") assertWritten(prepared());
      } catch (error) {
        progress.replacing = false;
        throw error;
      }
      act();
    };
    try {
      if (original && restored) {
        unchanged();
        const file = writeFileDurably(marker.temp, original);
        marker = { ...marker, file };
        unchanged();
        assertWritten(prepared());
        setMode(marker.temp, restored.mode, file);
        marker = this.store.transaction(() => {
          const current = this.store.get<InstructionUninstall>(
            `${UNINSTALL_PREFIX}${id}`,
          );
          if (current?.temp !== marker.temp)
            throw new RuntimeError(
              "PROJECTION_CHANGED",
              "Projection changed; try again",
            );
          this.assertUnwritten(id, marker.path);
          const staged = { ...current, file };
          this.store.set(`${UNINSTALL_PREFIX}${id}`, staged);
          return staged;
        });
      }
      this.store.transaction(() => {
        const record = this.store.get<InstructionRecord>(`instruction:${id}`);
        const adoption = this.adoption(id);
        const { path } = marker;
        // A file edited since the checks is checked again by a new run.
        const observed = targetUnchanged();
        if (
          !this.store.get(`${UNINSTALL_PREFIX}${id}`) ||
          (record?.eventId ?? null) !== marker.eventId ||
          (adoption?.original.digest ?? null) !== marker.restore
        )
          throw new RuntimeError("PROJECTION_CHANGED", "Projection changed; try again");
        // Checked again in the commit that changes the target.
        this.assertUnwritten(id, path);
        this.assertUnshared(id);
        const parent = dirname(path);
        if (
          adoption &&
          observed.kind === "file" &&
          observed.digest === marker.restore
        ) {
          // The bytes are already there: restore the saved mode and make the
          // data and its directory entry durable before the backup goes.
          this.fault?.("before-restore-sync");
          targetUnchanged();
          setMode(path, adoption.original.mode, requireValue(marker.file));
          syncDirectory(parent);
          unchanged();
        } else if (adoption) {
          replace("before-swap", () => {
            renameSync(marker.temp, path);
            const file = requireValue(marker.file);
            const source = renameSource(marker.temp, file);
            if (source) {
              unchanged();
              progress.replacing = false;
              failedRename = {
                file,
                digest: adoption.original.digest,
                linked: linkedRevision(source),
              };
              throw new RuntimeError("UNSAFE_FILE");
            }
          });
          afterFileReplacement(path, () => {
            this.fault?.("after-rename");
            syncDirectory(parent);
            unchanged();
          });
        } else {
          if (observed.kind !== "absent") {
            replace("before-unlink", () => {
              unlinkSync(path);
            });
            syncDirectory(parent);
          }
          unchanged();
        }
        this.forget(id);
        // The target now holds the original bytes, so its copy goes with the
        // adoption, under the lock so a concurrent adopt's copy is never lost.
        // Edited files backed up by force stay, even one with the same bytes.
        if (adoption && !marker.keep) removeCopy(adoption.original);
      });
    } catch (error) {
      if (!progress.replacing)
        try {
          this.store.transaction(() => {
            const current = this.store.get<InstructionUninstall>(
              `${UNINSTALL_PREFIX}${id}`,
            );
            if (current?.temp === marker.temp)
              this.abandon(
                marker.file === undefined ? current : { ...current, file: marker.file },
                failedRename,
              );
          });
          const key = this.uninstallCleanupKey(marker);
          if (directory)
            this.discard(
              key,
              marker.temp,
              directory,
              failedRename ? undefined : prepared(),
              failedRename,
            );
        } catch (found) {
          if (found instanceof RuntimeError) throw found;
          // recover() removes the marker and its temp file.
        }
      throw error;
    }
    return { restored, backup };
  }
  /**
   * Clears a target's projection state inside the caller's transaction. The
   * projects that adopted, synced or claim it are queued to drop it from their
   * configuration, so their next sync neither refuses the restored file nor
   * writes the removed one again.
   */
  private forget(id: string): void {
    const record = this.store.get<InstructionRecord>(`instruction:${id}`);
    const adoption = this.adoption(id);
    const path = record?.path ?? adoption?.path;
    if (path !== undefined)
      for (const project of new Set(
        [record?.project, adoption?.project, ...this.owners(id)].filter(
          (value): value is string => value !== undefined,
        ),
      ))
        this.store.set(`${UNCONFIGURE_PREFIX}${id}:${hash(project)}`, {
          id,
          path,
          project,
        } satisfies InstructionUnconfigure);
    this.store.delete(`instruction:${id}`);
    for (const [key] of this.store.entries(`instruction-history:${id}:`))
      this.store.delete(key);
    this.store.delete(`${ADOPTION_PREFIX}${id}`);
    this.store.db.prepare("DELETE FROM projection_owner WHERE projection_id=?").run(id);
    this.store.delete(`${UNINSTALL_PREFIX}${id}`);
    // A sync planned before this commit never writes the target again.
    this.store.set(`${RELEASE_PREFIX}${id}`, randomUUID());
  }
  private uninstallCleanupKey(marker: InstructionUninstall): string {
    return `${GUARDED_CLEANUP_PREFIX}${marker.id}:${hash(marker.temp)}`;
  }
  /**
   * Drops an uninstall that will not commit, inside the caller's transaction.
   * A cleanup entry names its temp file until that is removed; without a
   * directory it staged none. What a marker it replaced left unconfirmed still
   * is, so that one is put back.
   */
  private abandon(
    marker: InstructionUninstall,
    staged: StagedFile | undefined = marker.file && marker.restore !== null
      ? { file: marker.file, digest: marker.restore }
      : undefined,
  ): void {
    const { id, temp, directory, prior } = marker;
    const key = `${UNINSTALL_PREFIX}${id}`;
    if (directory)
      this.retire(key, this.uninstallCleanupKey(marker), temp, directory, staged);
    else this.store.delete(key);
    if (prior) this.store.set(key, prior);
  }
  /** Configuration removals queued by uninstalls, with their keys. */
  unconfigurations(): [string, InstructionUnconfigure][] {
    return this.store.entries<InstructionUnconfigure>(UNCONFIGURE_PREFIX);
  }
  /**
   * Runs apply for a queued removal under the lock and drops it in the same
   * commit; apply throws to keep it queued.
   */
  unconfigure(key: string, apply: (entry: InstructionUnconfigure) => void): void {
    this.store.transaction(() => {
      const entry = this.store.get<InstructionUnconfigure>(key);
      if (!entry) return;
      apply(entry);
      this.store.delete(key);
    });
  }
  /**
   * Finishes an uninstall whose process stopped: one whose target already
   * holds the restored bytes, or is gone when nothing was to be restored, has
   * its state cleared; any other is dropped and the target stays managed. While
   * the target's directory is not the recorded one the marker stays, unless
   * none was recorded and a real one is there now. recover()
   * then removes the temp files of dropped ones.
   */
  private recoverUninstalls(): string[] {
    const recovered: string[] = [];
    for (const [key, marker] of this.store.entries<InstructionUninstall>(
      UNINSTALL_PREFIX,
    )) {
      if (writerAlive(marker)) continue;
      try {
        const finished = this.store.transaction(() => {
          const current = this.store.get<InstructionUninstall>(key);
          if (current?.temp !== marker.temp) return false;
          const record = this.store.get<InstructionRecord>(`instruction:${marker.id}`);
          const parent = dirname(marker.path);
          const { directory } = current;
          if (directory === undefined) {
            // Only the managed file, still there and not the original, shows
            // that this uninstall did not land; anything else is unconfirmed.
            const present = directoryIdentity(parent);
            if (
              record &&
              record.digest !== marker.restore &&
              stateOf(record, observe(marker.path, true)) === "in-sync"
            )
              this.abandon({ ...current, directory: present });
            return false;
          }
          // Without a directory the uninstall changed nothing on disk, so once a
          // real one is there a new uninstall can check it.
          if (directory === null && presentDirectory(parent)) {
            this.abandon(current);
            return false;
          }
          // A restore landed only when the file the checked uninstall staged
          // or kept is at the path: matching bytes alone may be a hand-edit.
          const landed = () => {
            assertDirectory(parent, directory);
            if (marker.restore !== null && renameSource(current.temp, current.file)) return false;
            const observed = observeLinked(marker.path, current.file);
            return marker.restore === null
              ? observed.kind === "absent"
              : observed.kind === "file" &&
                  observed.digest === marker.restore &&
                  sameFile(identity(marker.path), current.file ?? null);
          };
          const done = landed() && (record?.eventId ?? null) === marker.eventId;
          if (done) {
            // The uninstall may have stopped before making its rename or
            // unlink durable, or before restoring the saved mode. A failure
            // throws here, so the marker, the record and the owners stay for
            // the next run.
            this.fault?.("before-recover-sync");
            assertDirectory(parent, directory);
            const adoption = this.adoption(marker.id);
            // setMode also makes the restored bytes durable.
            if (marker.restore !== null && adoption)
              setMode(marker.path, adoption.original.mode, requireValue(current.file));
            syncParent(marker.path);
            // A file put there since then keeps everything for the next run.
            if (!landed()) return false;
            this.forget(marker.id);
            // As uninstall does: the target holds the original bytes, so its
            // copy goes, under the lock. Edited files backed up by force stay.
            if (adoption && !marker.keep) removeCopy(adoption.original);
          } else {
            const source =
              marker.restore !== null &&
              current.file &&
              sameFile(identity(marker.path), current.file)
                ? renameSource(current.temp, current.file)
                : undefined;
            this.abandon(
              current,
              source && current.file && marker.restore !== null
                ? { file: current.file, digest: marker.restore, linked: linkedRevision(source) }
                : undefined,
            );
          }
          return done;
        });
        if (finished) recovered.push(marker.id);
      } catch {
        // The marker stays for the next run.
      }
    }
    return recovered;
  }
  /**
   * Finishes or rolls back writes whose process stopped between the journal
   * and the record commit. A target that is the journaled temp file, renamed
   * and unchanged, is committed; otherwise the record and owners stay as they
   * were, the staged temp file is removed and the target is left untouched.
   * A write whose recorded directory or kept version is gone waits for it, and
   * is rolled back once the hold has passed; one that recorded no directory is
   * never committed. Running it again is a no-op.
   */
  recover(): string[] {
    const recovered: string[] = this.recoverUninstalls();
    for (const [key, candidate] of this.journals()) {
      if (writerAlive(candidate)) continue;
      const { record, directory, generationDirectory } = candidate;
      const cleanupPrefix = directory ? GUARDED_CLEANUP_PREFIX : CLEANUP_PREFIX;
      const cleanupKey = `${cleanupPrefix}${record.id}:${record.eventId}`;
      let staged: InstructionCleanup["staged"];
      let outcome: "gone" | "committed" | "retired";
      try {
        outcome = this.store.transaction(() => {
          // Another process may have removed the journal or disabled its commit.
          const journal = this.store.get<InstructionJournal>(key);
          if (!journal) return "gone";
          const current = this.store.get<InstructionRecord>(`instruction:${record.id}`);
          const checkTarget = () => {
            directoryIdentity(dirname(record.path), directory);
          };
          const checkGeneration = () => {
            directoryIdentity(dirname(record.generation), generationDirectory);
          };
          const targetKept = () =>
            directory !== undefined && directoriesKept(journal.startedAt, checkTarget);
          // The target is still the renamed file in its recorded directory,
          // and the version kept for rollback still holds the same bytes.
          const landed = () => {
            const target = revisionAt(record.path);
            if (
              !installed(journal) ||
              stateOf(record, observe(record.path)) !== "in-sync"
            ) {
              // A directory that has just left also makes the file look gone.
              directoriesKept(journal.startedAt, checkTarget);
              return false;
            }
            return directoriesKept(journal.startedAt, () => {
              checkGeneration();
              const generation = revisionAt(record.generation);
              // Checked by its bytes, as rollback does: a directory made again
              // can get the identity of the lost one.
              if (stateOf(record, observe(record.generation, true)) !== "in-sync")
                throw new RuntimeError("PROJECTION_CHANGED");
              // Bytes are read from an open file, which may have left its path
              // meanwhile, so both paths are checked again after the last read.
              checkGeneration();
              checkTarget();
              if (
                !generation ||
                !target ||
                !sameFileRevision(target, revisionAt(record.path))
              )
                throw new RuntimeError("PROJECTION_CHANGED");
              checkTarget();
              checkGeneration();
              assertFileRevision(record.generation, generation);
            });
          };
          let finished = false;
          try {
            if (
              targetKept() &&
              (current?.eventId ?? null) === journal.basis &&
              // A target released since the writer read it is never claimed again.
              (journal.release === undefined ||
                journal.release === this.releaseMark(record.id)) &&
              landed()
            ) {
              // The writer may have stopped before making its rename durable.
              syncDirectory(dirname(record.path));
              finished = targetKept() && landed();
            }
          } catch (error) {
            // A sync failure is retryable while the recorded directory matches.
            if (targetKept()) throw error;
          }
          if (finished) {
            if (current) this.archive(current);
            this.store.set(`instruction:${record.id}`, record);
            // Only the claim the writer would have made: its guard checked
            // that claim under the lock that held the rename, and no release
            // happened since. A rollback claims nothing.
            const owner = journal.owner === undefined ? record.project : journal.owner;
            if (owner) this.addOwner(record.id, owner);
            this.store.delete(key);
            return "committed";
          }
          staged = journal.cleanup;
          if (directory && journal.file) {
            const source = sameFile(identity(record.path), journal.file)
              ? renameSource(journal.temp, journal.file)
              : undefined;
            staged = {
              file: journal.file,
              digest: record.digest,
              ...(source && { linked: linkedRevision(source) }),
            };
          }
          this.retire(key, cleanupKey, journal.temp, directory, staged);
          return "retired";
        });
      } catch {
        // The journal and the prior record stay; the next run retries, and
        // until then sync and doctor report this target as RECOVERY_PENDING.
        continue;
      }
      if (outcome === "committed") recovered.push(record.id);
      // Removed only once the journal is gone, so the temp file's inode cannot
      // be reused by another file while a journal still names it.
      if (outcome === "retired")
        this.discard(cleanupKey, candidate.temp, directory, undefined, staged);
    }
    // Temp files of writes that will never commit, whose process stopped
    // before unlinking them, or whose unlink failed. Removal is by path and
    // never touches ownership; an entry that still cannot be removed stays.
    for (const prefix of [CLEANUP_PREFIX, GUARDED_CLEANUP_PREFIX])
      for (const [
        key,
        { temp, directory, writer, staged },
      ] of this.store.entries<InstructionCleanup>(prefix))
        if (!writer || !writerAlive(writer))
          this.discard(key, temp, directory, undefined, staged);
    return recovered;
  }
  /**
   * What sync would find in a target that has no record: nothing, an
   * unmanaged file, or an adopted target, absent or still holding its original
   * bytes, unless edited since or the configured name resolves elsewhere.
   */
  private unrecordedState(
    id: string,
    path: string,
    resolution?: InstructionResolution,
  ): InstructionState {
    const observed = observe(path, resolution !== undefined);
    const adoption = this.adoption(id);
    if (!adoption) return observed.kind === "absent" ? "not-synced" : "collision";
    // An absent adopted target stays adopted, as sync reports it.
    if (
      observed.kind !== "absent" &&
      (observed.kind !== "file" || observed.digest !== adoption.original.digest)
    )
      return "diverged";
    // An adoption without its draft yet is still adopted, as sync reports it.
    return resolution &&
      "identity" in resolution &&
      adoption.draft &&
      !sameArtifact(adoption.draft, resolution.identity)
      ? "collision"
      : "adopted";
  }
  /**
   * Every recorded target plus configured targets that have no record yet. A
   * configured target reports the decision sync would make for it: the
   * catalog error, then a hand edit, then the ownership rule for the
   * artifact its name resolves to.
   */
  status(scope?: InstructionStatusScope, userHome = homedir()): InstructionStatus[] {
    const inspect = (fn: () => InstructionState): string => {
      try {
        return fn();
      } catch (error) {
        return error instanceof RuntimeError ? error.code : "UNREADABLE";
      }
    };
    const configured = new Map<
      string,
      { target: InstructionTarget; resolution: InstructionResolution }
    >();
    for (const entry of scope?.targets ?? [])
      configured.set(
        InstructionProjections.id(instructionPath(entry.target, userHome)),
        entry,
      );
    // Read under the lock so an in-flight write is never reported as a hand edit.
    return this.store.transaction(() => {
      const rows: InstructionStatus[] = this.records().map((record) => {
        const entry = configured.get(record.id);
        const row: InstructionStatus = {
          id: record.id,
          adapter: record.adapter,
          artifact: record.artifact,
          path: record.path,
          version: record.version.semanticVersion ?? record.version.id,
          configured: entry !== undefined,
          state: inspect(() =>
            stateOf(record, observe(record.path, entry !== undefined)),
          ),
        };
        const pending = this.recoveryPending(record.id)
          ? { ...row, state: "RECOVERY_PENDING", fileState: row.state }
          : row;
        if (!entry || !scope) return pending;
        // sync resolves every name before it looks at any file.
        const { resolution } = entry;
        if ("code" in resolution)
          return { ...row, state: resolution.code, fileState: row.state };
        if (pending !== row) return pending;
        // sync reports a hand edit or an unreadable file before ownership.
        if (row.state !== "in-sync" && row.state !== "missing") return row;
        if ("unverified" in resolution)
          return { ...row, state: "unverified", fileState: row.state };
        const decision = this.ownership(record, resolution.identity, scope.project);
        if (decision === "owned") return row;
        return {
          ...row,
          configuredArtifact: entry.target.artifact,
          owners: this.owners(record.id),
          state: decision === "collision" ? "collision" : "not-synced",
        };
      });
      for (const [id, { target, resolution }] of configured) {
        if (rows.some((row) => row.id === id)) continue;
        const path = instructionPath(target, userHome);
        const row: InstructionStatus = {
          id,
          adapter: target.adapter,
          artifact: target.artifact,
          path,
          version: null,
          configured: true,
          // Without a record any existing file is unmanaged unless adopted,
          // whatever the configured name resolves to.
          state: inspect(() => this.unrecordedState(id, path, resolution)),
        };
        // An adoption whose artifact does not exist yet is skipped by sync as
        // adopted rather than refused for the missing name, unless its file
        // was hand-edited, which sync refuses.
        const adoptedOnly =
          "code" in resolution &&
          resolution.code === "INSTRUCTIONS_NOT_FOUND" &&
          this.adoption(id)?.artifact === target.artifact;
        rows.push(
          adoptedOnly
            ? row.state === "adopted" ||
              row.state === "diverged" ||
              row.state === "UNSAFE_FILE"
              ? row
              : { ...row, state: "adopted", fileState: row.state }
            : "code" in resolution
              ? { ...row, state: resolution.code, fileState: row.state }
              : this.recoveryPending(id)
                ? { ...row, state: "RECOVERY_PENDING", fileState: row.state }
                : "unverified" in resolution
                  ? { ...row, state: "unverified", fileState: row.state }
                  : row,
        );
      }
      // An interrupted first write that recovery could not finish yet.
      for (const [, journal] of this.journals()) {
        const { record } = journal;
        if (writerAlive(journal) || rows.some((row) => row.id === record.id)) continue;
        rows.push({
          id: record.id,
          adapter: record.adapter,
          artifact: record.artifact,
          path: record.path,
          version: record.version.semanticVersion ?? record.version.id,
          configured: false,
          state: "RECOVERY_PENDING",
          fileState: inspect(() => this.unrecordedState(record.id, record.path)),
        });
      }
      // Adopted files no project configures.
      for (const adoption of this.store
        .entries<InstructionAdoption>(ADOPTION_PREFIX)
        .map(([, value]) => value)) {
        if (rows.some((row) => row.id === adoption.id)) continue;
        rows.push({
          id: adoption.id,
          adapter: "generic",
          artifact: adoption.artifact,
          path: adoption.path,
          version: null,
          configured: false,
          state: inspect(() => this.unrecordedState(adoption.id, adoption.path)),
        });
      }
      return rows;
    });
  }
}
