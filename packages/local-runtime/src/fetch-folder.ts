import { lstatSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  isWindowsUnwritablePath,
  normalizeBundlePath,
  unrepresentableTreeProblem,
  windowsPathCollisionKey,
} from "@skillplane/storage";
import { CloudWorkspaceProvider, verifyRetrievedFile } from "./cloud-provider.js";
import {
  RuntimeError,
  workspaceRefSchema,
  type Snapshot,
  type WorkspaceProvider,
  type WorkspaceRef,
} from "./contracts.js";
import { hash, safeDirectory, writeAtomic } from "./files.js";

export const FETCH_NOTE = ".skillplane-fetch.json";

export interface FetchFolderNote {
  skillId: string;
  slug: string;
  workspace: WorkspaceRef;
  versionId: string;
  semanticVersion: string;
  digest: string;
  files: { path: string; sha256: string }[];
  dir: string;
  partial?: true;
}

export class FetchFolderError extends RuntimeError {
  constructor(
    code: string,
    message: string,
    readonly exitCode = 1,
  ) {
    super(code, message);
  }
}

interface FetchFolderOptions {
  provider: WorkspaceProvider;
  name: string;
  dir: string;
  version?: string | undefined;
  digest?: string | undefined;
  path?: string | undefined;
  manifestOnly?: boolean;
  timeoutMs?: number | undefined;
  signal?: AbortSignal;
  progress?: (message: string) => void;
}

function fetchError(error: unknown): FetchFolderError {
  if (error instanceof FetchFolderError) return error;
  const code = error instanceof RuntimeError ? error.code : undefined;
  switch (code) {
    case "AUTHENTICATION_REQUIRED":
    case "CREDENTIAL_UNAVAILABLE":
    case "OAUTH_REFUSED":
    case "SECRET_SERVICE_UNAVAILABLE":
      return new FetchFolderError(
        "FETCH_SIGNED_OUT",
        "Run skillplane login or configure an access key.",
        3,
      );
    case "SKILL_NOT_FOUND":
    case "SKILL_VERSION_NOT_FOUND":
    case "VERSION_UNAVAILABLE":
    case "ASSET_NOT_FOUND":
    case "SKILL_FILE_NOT_FOUND":
      return new FetchFolderError(
        "FETCH_NOT_FOUND",
        "The published skill, version or file was not found.",
        4,
      );
    case "CLOUD_UNAVAILABLE":
    case "OAUTH_UNAVAILABLE":
      return new FetchFolderError("FETCH_NETWORK", "Could not reach Skillplane.", 5);
    case "ASSET_IDENTITY_MISMATCH":
    case "DIGEST_MISMATCH":
      return new FetchFolderError(
        "FETCH_CHECKSUM",
        "The content did not match the version's size or checksum.",
        6,
      );
    case "SKILL_NAME_AMBIGUOUS":
      return new FetchFolderError(
        code,
        "More than one skill has that name. Use its slug or ID.",
      );
    default:
      return new FetchFolderError(
        "FETCH_FAILED",
        "Could not fetch the skill into the destination.",
      );
  }
}

function checkPaths(paths: readonly string[]) {
  try {
    for (const path of paths) {
      if (normalizeBundlePath(path) !== path) throw new Error();
      if (process.platform === "win32" && isWindowsUnwritablePath(path))
        throw new Error();
    }
  } catch {
    throw new FetchFolderError(
      "FETCH_PATH_INVALID",
      "The skill contains an invalid file path.",
    );
  }
  if (
    unrepresentableTreeProblem(paths) ||
    ((process.platform === "win32" || process.platform === "darwin") &&
      unrepresentableTreeProblem(paths, windowsPathCollisionKey))
  )
    throw new FetchFolderError(
      "FETCH_PATH_COLLISION",
      "The skill contains colliding file paths.",
    );
}

function requireEmpty(dir: string) {
  try {
    if (lstatSync(dir).isDirectory() && readdirSync(dir).length === 0) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new FetchFolderError(
    "FETCH_DESTINATION_NOT_EMPTY",
    "The destination must be missing or empty.",
  );
}

function removeStaleStages(parent: string, prefix: string) {
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const owner = /^([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(entry.name.slice(prefix.length));
    if (!owner) continue;
    try {
      process.kill(Number(owner[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        rmSync(join(parent, entry.name), { recursive: true, force: true });
    }
  }
}

async function localSnapshot(
  options: FetchFolderOptions,
  signal: AbortSignal,
): Promise<Snapshot> {
  const { provider, name, version } = options;
  const published = await provider.publishedSkills();
  signal.throwIfAborted();
  let skill = published.find((item) => item.id === name || item.slug === name);
  if (!skill) {
    const listed = await provider.list();
    signal.throwIfAborted();
    const names = published.filter((item) =>
      listed.some((metadata) => metadata.id === item.id && metadata.name === name),
    );
    if (names.length > 1) throw new RuntimeError("SKILL_NAME_AMBIGUOUS");
    skill = names[0];
  }
  if (!skill) throw new RuntimeError("SKILL_NOT_FOUND");
  let id = skill.versionId;
  if (version !== undefined) {
    const versions = await provider.versions(skill.id);
    signal.throwIfAborted();
    const selected = versions.find(
      (item) =>
        item.state === "published" &&
        (item.semanticVersion === version || item.id === version),
    );
    if (!selected) throw new RuntimeError("VERSION_UNAVAILABLE");
    id = selected.id;
  }
  return provider.retrieve(skill.id, id);
}

export async function fetchSkillFolder(
  options: FetchFolderOptions,
): Promise<FetchFolderNote> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)
    throw new FetchFolderError(
      "ARGUMENT_INVALID",
      "--timeout must be a positive duration in seconds.",
    );
  if (options.path !== undefined && options.manifestOnly)
    throw new FetchFolderError(
      "ARGUMENT_INVALID",
      "Use either --path or --manifest-only.",
    );
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const { signal } = controller;
  const outstanding = new Set<string>();
  const timeError = () => {
    const path = [...outstanding].at(-1);
    return new FetchFolderError(
      "FETCH_TIMEOUT",
      path
        ? `Fetch timed out while downloading ${JSON.stringify(path)}.`
        : "Fetch timed out.",
      7,
    );
  };
  const interrupt = () =>
    controller.abort(new FetchFolderError("FETCH_INTERRUPTED", "Fetch interrupted."));
  const timer = setTimeout(() => controller.abort(timeError()), timeoutMs);
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason as Error), {
      once: true,
    });
  });
  const check = () => {
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw timeError();
  };
  const downloading = (path: string) => {
    check();
    outstanding.add(path);
    options.progress?.(`Downloading ${JSON.stringify(path)}`);
    return () => {
      check();
      outstanding.delete(path);
    };
  };
  let staged: string | undefined;
  try {
    options.signal?.addEventListener("abort", interrupt, { once: true });
    if (options.signal?.aborted) interrupt();
    return await Promise.race([
      aborted,
      (async () => {
        check();
        const dir = resolve(options.dir);
        const parent = dirname(dir);
        const prefix = `.skillplane-fetch-${hash(basename(dir).normalize("NFC").toLowerCase()).slice(0, 20)}-`;
        safeDirectory(parent);
        removeStaleStages(parent, prefix);
        requireEmpty(dir);
        options.progress?.("Reading published version");
        const { provider } = options;
        const loaded =
          provider instanceof CloudWorkspaceProvider
            ? {
                provider,
                cloud: true as const,
                result: await provider.fetchPublishedManifest(
                  options.name,
                  options.version,
                  signal,
                ),
              }
            : { cloud: false as const, result: await localSnapshot(options, signal) };
        const { result } = loaded;
        check();
        if (result.version.state !== "published" || !result.version.semanticVersion)
          throw new RuntimeError("VERSION_UNAVAILABLE");
        const { version, skill } = result;
        if (options.digest !== undefined && options.digest !== version.digest)
          throw new RuntimeError("DIGEST_MISMATCH");
        const inventory = loaded.cloud
          ? loaded.result.files
          : loaded.result.bundle.manifest.files;
        checkPaths(inventory.map((file) => file.path));
        if (options.path !== undefined) checkPaths([options.path]);
        const selected = options.manifestOnly
          ? []
          : inventory.filter(
              (file) => options.path === undefined || file.path === options.path,
            );
        if (options.path !== undefined && selected.length === 0)
          throw new RuntimeError("ASSET_NOT_FOUND");
        const stage = mkdtempSync(join(parent, `${prefix}${String(process.pid)}-`));
        staged = stage;
        const bytes = loaded.cloud
          ? await loaded.provider.fetchManifestFiles(
              loaded.result,
              selected,
              signal,
              downloading,
            )
          : loaded.result.bundle.files;
        check();
        const note: FetchFolderNote = {
          skillId: skill.id,
          slug: skill.slug,
          workspace: workspaceRefSchema.parse(provider.workspace),
          versionId: version.id,
          semanticVersion: result.version.semanticVersion,
          digest: version.digest,
          files: inventory.map(({ path, sha256 }) => ({ path, sha256 })),
          dir,
          ...(options.path !== undefined || options.manifestOnly
            ? { partial: true }
            : {}),
        };
        for (const descriptor of selected) {
          check();
          const content = bytes.get(descriptor.path);
          if (!content) throw new RuntimeError("DIGEST_MISMATCH");
          if (!loaded.cloud) verifyRetrievedFile(descriptor, content);
          writeAtomic(join(stage, descriptor.path), content);
        }
        writeAtomic(join(stage, FETCH_NOTE), JSON.stringify(note) + "\n");
        await setImmediate();
        check();
        requireEmpty(dir);
        try {
          renameSync(stage, dir);
        } catch (error) {
          requireEmpty(dir);
          throw error;
        }
        staged = undefined;
        return note;
      })(),
    ]);
  } catch (error) {
    throw fetchError(error);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", interrupt);
    controller.abort();
    if (staged !== undefined) rmSync(staged, { recursive: true, force: true });
  }
}
