import {
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  fsyncSync,
  renameSync,
  readdirSync,
  rmSync,
  type BigIntStats,
} from "node:fs";
import { dirname, resolve, parse, join, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { RuntimeError } from "./contracts.js";

export const hash = (bytes: string | Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");
/**
 * Resolve a directory path while rejecting unsafe ownership and symlink
 * traversal. Without `create` it only checks the ancestors that exist and
 * changes nothing; the rest would be created by this user with mode 0700.
 */
export function safeDirectory(path: string, create = true): string {
  path = resolve(path);
  const root = parse(path).root;
  let current = root;
  for (const part of path.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part);
    if (!create)
      try {
        lstatSync(current);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return path;
        throw e;
      }
    else if (!existsSync(current))
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (e) {
        // A concurrent writer created it, or it is a dangling symlink that
        // existsSync followed; the lstat checks below decide either way.
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new RuntimeError("SYMLINK_FORBIDDEN");
    // Local installation paths must not be replaceable by other OS users.
    // A root-owned sticky temporary directory protects the caller-owned child.
    const uid = process.getuid?.();
    if (
      uid !== undefined &&
      ((stat.uid !== uid && stat.uid !== 0) ||
        ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && stat.mode & 0o1000)))
    )
      throw new RuntimeError(
        "UNSAFE_DIRECTORY",
        "Projection ancestors must be owned by this user or root and not writable by other users",
      );
  }
  return path;
}
/** The device and inode of a directory, compared to detect a swapped one. */
export interface DirectoryIdentity {
  dev: string;
  ino: string;
}
/**
 * Returns the identity of the real directory at path. With expected, refuses
 * with SYMLINK_FORBIDDEN unless path still names that same directory: one
 * moved away, replaced by a symlink or by another directory is refused.
 * Every path component must be a real directory. Without expected, a missing
 * directory throws ENOENT.
 */
export function directoryIdentity(
  path: string,
  expected?: DirectoryIdentity,
): DirectoryIdentity {
  let stat;
  try {
    const absolute = resolve(path);
    const { root } = parse(absolute);
    let current = root;
    stat = lstatSync(current, { bigint: true });
    for (const part of absolute.slice(root.length).split(sep).filter(Boolean)) {
      if (!stat.isDirectory()) break;
      current = join(current, part);
      stat = lstatSync(current, { bigint: true });
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!expected || (code !== "ENOENT" && code !== "ENOTDIR"))
      throw error;
    stat = null;
  }
  const found =
    stat?.isDirectory() && !stat.isSymbolicLink()
      ? { dev: String(stat.dev), ino: String(stat.ino) }
      : null;
  if (!found && !expected)
    throw new RuntimeError(
      "SYMLINK_FORBIDDEN",
      `${path} is a symlink or not a directory; Skillplane writes only into a real directory`,
    );
  if (
    !found ||
    (expected && (found.dev !== expected.dev || found.ino !== expected.ino))
  )
    throw new RuntimeError(
      "SYMLINK_FORBIDDEN",
      `${path} was replaced while Skillplane was using it; nothing was written there`,
    );
  return found;
}
export function readSafe(path: string, max = 30 * 1024 * 1024): Buffer {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > max)
    throw new RuntimeError("UNSAFE_FILE");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export interface FileIdentity {
  dev: string;
  ino: string;
}
export interface FileRevision extends FileIdentity {
  ctimeNs: string;
  mtimeNs: string;
  size: string;
}
export function fileRevision(stat: BigIntStats): FileRevision {
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    ctimeNs: String(stat.ctimeNs),
    mtimeNs: String(stat.mtimeNs),
    size: String(stat.size),
  };
}
export function sameFile(a: FileIdentity | null, b: FileIdentity | null): boolean {
  return a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
}
export function sameFileRevision(a: FileRevision, b: FileRevision | null | undefined): boolean {
  return (
    b != null &&
    sameFile(a, b) &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs &&
    a.size === b.size
  );
}
export interface StagedFile {
  file: FileIdentity;
  digest: string;
  linked?: FileRevision & { birthtimeNs: string; links: string };
}
/** A copy may fail before the complete contents can be recorded. */
export type StagedTemp = StagedFile | { file: FileRevision; digest?: never; linked?: never };

export function linkedRevision(stat: BigIntStats): NonNullable<StagedFile["linked"]> {
  return {
    ...fileRevision(stat),
    birthtimeNs: String(stat.birthtimeNs),
    links: String(stat.nlink),
  };
}

export interface AtomicWriteTemp {
  path: string;
  /** True once exclusive creation succeeds, until the rename consumes it. */
  pending: boolean;
  staged?: StagedTemp;
}

export interface GuardedWrite {
  /** A same-directory temp path already registered for cleanup by the caller. */
  temp: AtomicWriteTemp;
  check: () => void;
}

/** A rename of two names for the same inode can leave the source in place. */
export function renameSource(temp: string, file?: FileIdentity): BigIntStats | undefined {
  try {
    const stat = lstatSync(temp, { bigint: true, throwIfNoEntry: false });
    return stat && (!file || (stat.isFile() && sameFile(fileRevision(stat), file)))
      ? stat
      : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Reports directory refusals raised once the file has already been replaced. */
export function afterFileReplacement(path: string, check: () => void): void {
  try {
    check();
  } catch (error) {
    if (error instanceof RuntimeError && error.code === "SYMLINK_FORBIDDEN")
      throw new RuntimeError(
        error.code,
        `${path} was replaced, but the directory check failed afterwards`,
      );
    throw error;
  }
}

/** Replaces path by a same-directory rename and checks the guard before returning. */
export function writeAtomic(
  path: string,
  data: string | Uint8Array,
  guard?: GuardedWrite,
): void {
  guard?.check();
  // A checked write's callers create its directory first; creating one here
  // could put it inside a replacement swapped in since the check.
  const parent = safeDirectory(dirname(path), guard === undefined);
  if (existsSync(path) && !lstatSync(path).isFile())
    throw new RuntimeError("UNSAFE_FILE");
  const temp = guard?.temp.path ?? join(parent, `.skillplane-write-${randomUUID()}`);
  guard?.check();
  let staged: FileIdentity | undefined;
  let linked: FileRevision | undefined;
  let pending = false;
  try {
    const fd = openSync(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const stat = fstatSync(fd, { bigint: true });
      staged = { dev: String(stat.dev), ino: String(stat.ino) };
      pending = true;
      if (guard) {
        guard.temp.pending = true;
        guard.temp.staged = { file: fileRevision(stat) };
      }
      try {
        writeFileSync(fd, data);
      } catch (error) {
        if (guard) {
          try {
            guard.temp.staged = { file: fileRevision(fstatSync(fd, { bigint: true })) };
          } catch {
            // Keep the last verified revision if the descriptor cannot be read.
          }
        }
        throw error;
      }
      if (guard) guard.temp.staged = { file: staged, digest: `sha256:${hash(data)}` };
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    guard?.check();
    renameSync(temp, path);
    const source = renameSource(temp, staged);
    if (source) {
      guard?.check();
      linked = fileRevision(source);
      if (guard?.temp.staged?.digest !== undefined)
        guard.temp.staged.linked = linkedRevision(source);
      throw new RuntimeError("UNSAFE_FILE");
    }
    pending = false;
    if (guard) guard.temp.pending = false;
    afterFileReplacement(path, () => {
      syncDirectory(parent);
      guard?.check();
    });
  } finally {
    if (!guard && pending && staged) {
      const source = renameSource(temp, staged);
      if (source && (!linked || sameFileRevision(fileRevision(source), linked)))
        rmSync(temp, { force: true });
    }
  }
}
export function inventory(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isSymbolicLink()) throw new RuntimeError("SYMLINK_FORBIDDEN");
      if (entry.isDirectory()) walk(join(dir, entry.name), name + "/");
      else if (entry.isFile()) result[name] = hash(readSafe(join(dir, entry.name)));
      else throw new RuntimeError("UNSAFE_FILE");
    }
  };
  if (lstatSync(root).isSymbolicLink()) throw new RuntimeError("SYMLINK_FORBIDDEN");
  walk(root, "");
  return result;
}
