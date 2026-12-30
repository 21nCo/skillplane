import { randomUUID } from "node:crypto";
import { linkSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { digestSchema, fileDigestSchema, stableIdSchema } from "@skillplane/mcp-schema";
import {
  applyAmendmentOperations,
  parseAmendmentOperations,
} from "@skillplane/shared-domain/amendment-operations";
import {
  BUNDLE_LIMITS,
  bytewisePathCompare,
  isWindowsUnwritablePath,
  normalizeBundlePath,
  stableJson,
  unrepresentableTreeProblem,
  windowsPathCollisionKey,
} from "@skillplane/storage";
import { valid } from "semver";
import { z } from "zod";
import {
  CloudWorkspaceProvider,
  folderAmendRequestSchema,
  isAmendArgumentRefusal,
  McpReplyError,
  type FolderAmendAnswer,
  type FolderAmendRequest,
} from "./cloud-provider.js";
import {
  RuntimeError,
  workspaceKey,
  workspaceRefSchema,
  type WorkspaceProvider,
  type WorkspaceRef,
} from "./contracts.js";
import { FETCH_NOTE, type FetchFolderNote } from "./fetch-folder.js";
import {
  directoryIdentity,
  hash,
  readSafe,
  syncDirectory,
  writeAtomic,
} from "./files.js";

export const PENDING_AMEND = ".skillplane-amend-pending.json";
export const AMEND_KEY_HELP =
  "Use a Skillplane access key with skills:amend and add it with skillplane profile add ALIAS ENDPOINT ACCOUNT.";
const generatedPaths = new Set(["skill.json", "skill.lock.json"]);
const tempName = /^\.skillplane-write-[a-f0-9-]{36}$/u;
// Default HTTP request body limit in the server's @mcpfn/core transport.
const MCP_REQUEST_LIMIT_BYTES = 4 * 1024 * 1024;

export class AmendFolderError extends RuntimeError {
  constructor(
    code: string,
    message: string,
    readonly exitCode = 1,
  ) {
    super(code, message);
  }
}

interface AmendFolderOptions {
  dir: string;
  workspace: WorkspaceRef;
  connect: () => WorkspaceProvider;
  summary?: string | undefined;
  why?: string | undefined;
  evidence?: string | undefined;
  checked?: string | undefined;
  step?: string | undefined;
  model?: string | undefined;
  dryRun?: boolean;
  ontoLatest?: boolean;
  signal?: AbortSignal;
  report: (message: string) => void;
}

const noteSchema = z
  .object({
    skillId: stableIdSchema,
    slug: stableIdSchema,
    workspace: workspaceRefSchema,
    versionId: stableIdSchema,
    semanticVersion: z.string().refine((version) => valid(version) !== null),
    digest: digestSchema,
    files: z
      .array(z.object({ path: z.string(), sha256: fileDigestSchema }).strict())
      .min(1)
      .max(BUNDLE_LIMITS.files),
    dir: z.string().refine(isAbsolute),
  })
  .strict();

const faultsSchema = z
  .array(
    z.object({
      field: z.string().min(1),
      fault: z.string().min(1),
      expected: z.string(),
    }),
  )
  .min(1)
  .max(50);

const definiteRefusals = new Set([
  "AUTHENTICATION_REQUIRED",
  "AUTH_INVALID",
  "AUTH_SCOPE_REQUIRED",
  "WORKSPACE_FORBIDDEN",
  "VALIDATION_FAILED",
  "NOT_FOUND",
  "SKILL_NOT_FOUND",
  "SKILL_VERSION_NOT_FOUND",
  "SKILL_VERSION_CONFLICT",
  "SKILL_PUBLISH_CONFLICT",
  "SKILL_VERSION_REVOKED",
  "SKILL_ARCHIVED",
  "SKILL_BUNDLE_INVALID",
  "SKILL_BUNDLE_TOO_LARGE",
  "SKILL_PATH_INVALID",
  "SKILL_DEPENDENCY_CONFLICT",
  "LEARNING_METADATA_INVALID",
  "AMENDMENT_POLICY_DENIED",
  "IDEMPOTENCY_KEY_REQUIRED",
  "IDEMPOTENCY_KEY_REUSED",
]);
const optionText = z.string().trim().min(1);
/** The saved file: the exact request and a mark for the access key that sent it. */
const pendingSchema = z
  .object({
    sender: z.string().regex(/^[a-f0-9]{16}$/u),
    request: folderAmendRequestSchema,
  })
  .strict();
type PendingAmend = z.infer<typeof pendingSchema>;
const learningOptions = z.object({
  summary: optionText.max(2_000),
  why: optionText.max(10_000),
  evidence: optionText.max(2_000).optional(),
  checked: optionText.max(2_000).optional(),
  model: optionText.max(160).optional(),
  step: z.enum(["patch", "minor", "major"]).default("patch"),
});

function folderError(error: unknown): AmendFolderError {
  if (error instanceof AmendFolderError) return error;
  const code = error instanceof RuntimeError ? error.code : "AMEND_FAILED";
  switch (code) {
    case "PROFILE_IDENTITY_CONFLICT":
    case "CREDENTIAL_UNAVAILABLE":
    case "SECRET_SERVICE_UNAVAILABLE":
    case "AUTHENTICATION_REQUIRED":
    case "AUTH_INVALID":
      return new AmendFolderError(code, AMEND_KEY_HELP, 3);
    case "AUTH_SCOPE_REQUIRED":
      return new AmendFolderError(code, AMEND_KEY_HELP);
    case "NOT_FOUND":
    case "SKILL_NOT_FOUND":
    case "SKILL_VERSION_NOT_FOUND":
    case "SKILL_FILE_NOT_FOUND":
    case "VERSION_UNAVAILABLE":
      return new AmendFolderError(
        code,
        "The published skill, version or file was not found.",
        4,
      );
    case "CLOUD_UNAVAILABLE":
      return new AmendFolderError(
        code,
        "Could not reach Skillplane or receive its answer.",
        5,
      );
    case "DIGEST_MISMATCH":
    case "ASSET_IDENTITY_MISMATCH":
      return new AmendFolderError(
        code,
        "The content did not match the version's checksum.",
        6,
      );
    case "CLOUD_RESPONSE_INVALID":
      return new AmendFolderError(
        code,
        "Skillplane returned an unreadable amendment answer.",
      );
    case "CLOUD_TIMEOUT":
      return new AmendFolderError(code, "Amend timed out.", 7);
    case "SKILL_VERSION_CONFLICT":
    case "SKILL_PUBLISH_CONFLICT":
      return new AmendFolderError(
        code,
        "The published base changed before the amendment could be sent.",
      );
  }
  if (error instanceof Error && error.name === "TimeoutError")
    return new AmendFolderError("CLOUD_TIMEOUT", "Amend timed out.", 7);
  if (error instanceof McpReplyError) {
    const faults = error.details?.faults;
    if (typeof faults === "string" && faults.length <= 16_384) {
      try {
        const parsed = faultsSchema.parse(JSON.parse(faults));
        return new AmendFolderError(
          code,
          parsed
            .map(
              ({ field, fault, expected }) =>
                `- ${field}: ${fault}${expected ? ` (expected ${expected})` : ""}`,
            )
            .join("\n"),
        );
      } catch {
        // Older servers and malformed fault lists still have the plain message.
      }
    }
    return new AmendFolderError(code, error.message);
  }
  if (isAmendArgumentRefusal(error))
    return new AmendFolderError(code, "Skillplane refused the amendment arguments.");
  return new AmendFolderError(code, "Could not complete the folder amendment.");
}

function validPath(path: string, directory = false): void {
  try {
    if (
      normalizeBundlePath(path, directory) === path &&
      (process.platform !== "win32" || !isWindowsUnwritablePath(path))
    )
      return;
  } catch {
    // Bundle path errors can include user-supplied path data.
  }
  throw new AmendFolderError(
    "AMEND_PATH_INVALID",
    "The folder contains an unsafe skill path.",
  );
}

function checkTree(paths: string[]): void {
  if (unrepresentableTreeProblem(paths, windowsPathCollisionKey))
    throw new AmendFolderError(
      "AMEND_PATH_INVALID",
      "The folder contains colliding skill paths.",
    );
}

function readNote(path: string, workspace: WorkspaceRef): FetchFolderNote {
  try {
    const note = noteSchema.parse(JSON.parse(readSafe(path, 1024 * 1024).toString()));
    if (workspaceKey(note.workspace) !== workspaceKey(workspace)) throw new Error();
    const paths = note.files.map(({ path }) => path);
    paths.forEach((path) => validPath(path));
    checkTree(paths);
    if (!paths.includes("SKILL.md") || !paths.includes("skill.json")) throw new Error();
    return note;
  } catch {
    throw new AmendFolderError(
      "AMEND_NOTE_INVALID",
      "Fetch the whole skill from this workspace before amending the folder.",
    );
  }
}

interface LocalFile {
  bytes: Buffer;
  sha256: string;
}
function folderFiles(
  dir: string,
  base: ReadonlyMap<string, string>,
): Map<string, LocalFile> {
  const files = new Map<string, LocalFile>();
  let total = 0;
  function walk(prefix: string) {
    const pathToRead = join(dir, prefix);
    directoryIdentity(pathToRead);
    for (const entry of readdirSync(pathToRead, { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (!entry.isFile() && !entry.isDirectory())
        throw new AmendFolderError(
          "AMEND_PATH_INVALID",
          "The folder contains a symbolic link or special file.",
        );
      if (path === FETCH_NOTE || path === PENDING_AMEND || tempName.test(path)) {
        if (entry.isFile()) continue;
      }
      // Finder leaves this file in every folder that it opens.
      if (entry.name === ".DS_Store" && entry.isFile() && !base.has(path)) continue;
      validPath(path, entry.isDirectory());
      if (entry.isDirectory()) {
        walk(path + "/");
      } else if (!generatedPaths.has(path)) {
        const bytes = readSafe(join(dir, path), BUNDLE_LIMITS.fileBytes);
        total += bytes.length;
        if (total > BUNDLE_LIMITS.expandedBytes || files.size >= BUNDLE_LIMITS.files)
          throw new AmendFolderError(
            "SKILL_BUNDLE_TOO_LARGE",
            "The folder exceeds the skill size limits.",
          );
        files.set(path, { bytes, sha256: hash(bytes) });
      }
    }
  }
  walk("");
  checkTree([...files.keys()]);
  return files;
}

function inventory(files: FetchFolderNote["files"]): Map<string, string> {
  const paths = files.map(({ path }) => path);
  paths.forEach((path) => validPath(path));
  checkTree(paths);
  return new Map(
    files
      .filter(({ path }) => !generatedPaths.has(path))
      .map(({ path, sha256 }) => [path, sha256]),
  );
}

function changedPaths(
  left: Map<string, string>,
  right: Map<string, { sha256: string } | string>,
): string[] {
  return [...new Set([...left.keys(), ...right.keys()])]
    .sort(bytewisePathCompare)
    .filter((path) => {
      const other = right.get(path);
      return left.get(path) !== (typeof other === "string" ? other : other?.sha256);
    });
}

function readPending(path: string): PendingAmend | undefined {
  try {
    const data: unknown = JSON.parse(
      readSafe(path, 2 * BUNDLE_LIMITS.expandedBytes).toString(),
    );
    const parsed = pendingSchema.parse(data);
    for (const change of parseAmendmentOperations(parsed.request.changes))
      validPath(change.path);
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new AmendFolderError(
      "AMEND_PENDING_INVALID",
      "The saved amendment request is damaged or unsafe.",
    );
  }
}

function persistPending(dir: string, path: string, pending: PendingAmend) {
  const stage = join(dir, `.skillplane-write-${randomUUID()}`);
  try {
    writeAtomic(stage, JSON.stringify(pending) + "\n");
    linkSync(stage, path);
    syncDirectory(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new AmendFolderError(
        "AMEND_PENDING_EXISTS",
        "Another amendment is pending for this folder. Run amend again.",
      );
    throw error;
  } finally {
    rmSync(stage, { force: true });
  }
}

function reportAnswer(
  answer: FolderAmendAnswer,
  report: AmendFolderOptions["report"],
): boolean {
  const { result, candidate } = answer;
  if (!result) {
    report("This Skillplane server did not return an amendment result.");
    if (
      candidate.state === "published" &&
      candidate.semanticVersion &&
      answer.autoPublished
    ) {
      report(`Published as ${candidate.semanticVersion} (${candidate.id}).`);
      return true;
    }
    return false;
  }
  if (
    result.versionId !== candidate.id ||
    result.semanticVersion !== candidate.semanticVersion ||
    (result.outcome === "published" &&
      (candidate.state !== "published" ||
        !candidate.semanticVersion ||
        !answer.autoPublished)) ||
    (result.outcome === "waiting" &&
      (candidate.state !== "candidate" || answer.autoPublished))
  )
    throw new AmendFolderError(
      "CLOUD_RESPONSE_INVALID",
      "Skillplane returned inconsistent amendment results.",
    );
  if (result.outcome === "published") {
    report(result.message);
    report(`Published version ID: ${candidate.id}`);
    return true;
  }
  report(result.message);
  report(`Waiting for review: ${result.reason}`);
  if (result.rule) {
    const { source, index } = result.rule;
    report(`Rule: ${source}${index === null ? "" : ` (index ${String(index)})`}`);
  }
  if (result.limit) {
    const { used, allowed, scope, resetsAt } = result.limit;
    report(
      `Limit: ${String(used)} of ${String(allowed)} for this ${scope}, resets at ${resetsAt}`,
    );
  }
  if (result.reviewUrl) report(result.reviewUrl);
  return false;
}

function operation(
  path: string,
  local: LocalFile | undefined,
  sha: string | undefined,
): FolderAmendRequest["changes"][number] {
  if (!local && sha) return { operation: "delete", path, expectedSha256: sha };
  if (!local) throw new RuntimeError("AMEND_PATH_INVALID");
  const text = local.bytes.toString("utf8");
  const content = Buffer.from(text).equals(local.bytes)
    ? { content: text }
    : { contentBase64: local.bytes.toString("base64") };
  return sha
    ? { operation: "replace", path, expectedSha256: sha, ...content }
    : { operation: "add", path, expectedSha256: null, ...content };
}

export async function amendSkillFolder(options: AmendFolderOptions): Promise<void> {
  const { workspace, report } = options;
  const dir = resolve(options.dir);
  const notePath = join(dir, FETCH_NOTE);
  const pendingPath = join(dir, PENDING_AMEND);
  const signal = options.signal ?? AbortSignal.timeout(120_000);
  try {
    let identity;
    try {
      identity = directoryIdentity(dir);
    } catch {
      throw new AmendFolderError(
        "AMEND_PATH_INVALID",
        "Use a real skill folder without symbolic links.",
      );
    }
    const checkDirectory = () => directoryIdentity(dir, identity);
    const note = readNote(notePath, workspace);
    const base = inventory(note.files);
    const pending = readPending(pendingPath);
    if (pending && pending.request.skillId !== note.skillId)
      throw new AmendFolderError(
        "AMEND_PENDING_INVALID",
        "The saved amendment request belongs to another skill.",
      );
    if (pending && options.dryRun) {
      report("Dry run: an earlier amendment is pending.");
      return;
    }
    const inputs = pending ? undefined : learningOptions.safeParse(options);
    if (inputs && !inputs.success) {
      const flags = [
        ...new Set(inputs.error.issues.map((issue) => `--${String(issue.path[0])}`)),
      ];
      throw new AmendFolderError(
        "AMEND_ARGUMENT_INVALID",
        `Supply valid values for ${flags.join(", ")}.`,
      );
    }
    const provider = options.connect();
    if (!(provider instanceof CloudWorkspaceProvider) || provider.serverDeclaresCaller)
      throw new AmendFolderError("AMEND_ACCESS_KEY_REQUIRED", AMEND_KEY_HELP);
    if (workspaceKey(provider.workspace) !== workspaceKey(workspace))
      throw new AmendFolderError(
        "AMEND_NOTE_INVALID",
        "Fetch the whole skill from this workspace before amending the folder.",
      );

    const sender = await provider.senderMark();
    if (pending && pending.sender !== sender)
      throw new AmendFolderError(
        "AMEND_PENDING_SENDER",
        `An earlier amendment from this folder was sent with another access key, and its answer is missing. Run amend with that key. If you no longer have it, check whether the change waits or was published. If it did not arrive, delete ${PENDING_AMEND} and run amend again to send the change.`,
      );

    /** Returns the review's ID when an earlier, rejected change answered this new one. */
    const submit = async (
      request: FolderAmendRequest,
      replayed: boolean,
    ): Promise<string | undefined> => {
      let saved: PendingAmend = { sender, request };
      const pendingBody = () => {
        checkDirectory();
        return stableJson(readPending(pendingPath) ?? null);
      };
      const stillPending = () => pendingBody() === stableJson(saved);
      const clear = () => {
        if (stillPending()) {
          rmSync(pendingPath);
          syncDirectory(dir);
        }
      };
      const furtherChanges = () => {
        checkDirectory();
        const requested = new Map(base);
        for (const change of parseAmendmentOperations(request.changes)) {
          if (change.operation === "delete") requested.delete(change.path);
          else if (change.contentBase64 !== null)
            requested.set(
              change.path,
              hash(Buffer.from(change.contentBase64, "base64")),
            );
        }
        const further = changedPaths(requested, folderFiles(dir, base));
        return further.length
          ? `The folder has further changes: ${further.map((path) => JSON.stringify(path)).join(", ")}.`
          : "The folder has no further changes.";
      };
      let answer: FolderAmendAnswer;
      try {
        answer = await provider.amend(request, {
          signal,
          beforeFallback: (request) => {
            const body = pendingBody();
            const fallback = { sender, request };
            if (body === stableJson(saved))
              writeAtomic(pendingPath, JSON.stringify(fallback) + "\n");
            else if (body !== stableJson(fallback))
              throw new AmendFolderError(
                "AMEND_PENDING_CHANGED",
                "The saved amendment changed before it could be retried.",
              );
            saved = fallback;
          },
        });
      } catch (error) {
        if (
          isAmendArgumentRefusal(error) ||
          (error instanceof McpReplyError &&
            !error.retryable &&
            definiteRefusals.has(error.code))
        ) {
          clear();
          if (replayed) {
            const refusal = folderError(error);
            report(refusal.message);
            throw new AmendFolderError(
              refusal.code,
              furtherChanges(),
              refusal.exitCode,
            );
          }
        }
        throw error;
      }
      // The server repeats its first answer, also when the change was decided since.
      const status =
        answer.candidate.state === "candidate"
          ? await provider
              .reviewStatus(note.skillId, answer.review.id, signal)
              .catch(() => undefined)
          : "approved";
      if (answer.candidate.state === "candidate" && status && status !== "pending") {
        clear();
        if (status === "rejected" && !replayed) return answer.review.id;
        report(`This change no longer waits for review: ${status}.`);
        report(furtherChanges());
        return;
      }
      const published = reportAnswer(answer, report);
      if (!status) report("Could not check whether this change still waits.");
      if (
        note.versionId !== request.baseVersionId &&
        note.versionId !== answer.candidate.id
      ) {
        report(
          "Fetch the skill again before sending further changes from this folder.",
        );
      } else if (published && note.versionId !== answer.candidate.id) {
        const { version, files } = await provider.publishedManifest(
          note.skillId,
          answer.candidate.id,
          signal,
        );
        if (
          version.digest !== answer.candidate.digest ||
          version.semanticVersion !== answer.candidate.semanticVersion
        )
          throw new RuntimeError("DIGEST_MISMATCH");
        inventory(files);
        if (stillPending()) {
          const next: FetchFolderNote = {
            ...note,
            versionId: version.id,
            semanticVersion: z.string().parse(version.semanticVersion),
            digest: version.digest,
            files: files.map(({ path, sha256 }) => ({ path, sha256 })),
            dir,
          };
          writeAtomic(notePath, JSON.stringify(next) + "\n");
        }
      }
      clear();
      if (replayed) report(furtherChanges());
      return;
    };

    if (pending) {
      await submit(pending.request, true);
      return;
    }

    const local = folderFiles(dir, base);
    const touched = changedPaths(base, local);
    if (touched.length === 0) {
      report("No changes in the folder.");
      return;
    }
    const current = await provider.publishedManifest(note.skillId, undefined, signal);
    const newest = inventory(current.files);
    const moved = current.version.id !== note.versionId;
    if (moved) {
      const remote = changedPaths(base, newest);
      const remotePaths = new Set(remote.map(windowsPathCollisionKey));
      const overlaps = touched.filter((path) =>
        remotePaths.has(windowsPathCollisionKey(path)),
      );
      const list = (paths: string[]) =>
        paths.map((path) => JSON.stringify(path)).join(", ") || "none";
      const version = `${current.version.semanticVersion ?? current.version.id} (${current.version.id})`;
      if (!options.ontoLatest || overlaps.length !== 0)
        throw new AmendFolderError(
          "AMEND_BASE_CHANGED",
          `The latest version is ${version}.\nChanged in that version: ${list(remote)}.\nOverlap: ${list(overlaps)}.`,
        );
      report(`Moving the amendment onto ${version}.`);
    } else if (
      current.version.digest !== note.digest ||
      changedPaths(base, newest).length !== 0
    ) {
      throw new RuntimeError("DIGEST_MISMATCH");
    }
    if (!inputs?.success) throw new RuntimeError("AMEND_ARGUMENT_INVALID");
    const { summary, why, evidence, checked, model, step } = inputs.data;
    const changes = touched.map((path) =>
      operation(path, local.get(path), newest.get(path)),
    );
    const operations = parseAmendmentOperations(changes);
    const necessary = new Set(
      operations.filter(({ operation }) => operation !== "add").map(({ path }) => path),
    );
    const originals = await provider.fetchManifestFiles(
      current,
      current.files.filter(({ path }) => necessary.has(path)),
      signal,
    );
    await applyAmendmentOperations(originals, operations);
    const proposed = new Map(newest);
    for (const change of changes) {
      if (change.operation === "delete") proposed.delete(change.path);
      else proposed.set(change.path, local.get(change.path)?.sha256 ?? "");
    }
    checkTree([...proposed.keys()]);
    if (!proposed.has("SKILL.md"))
      throw new AmendFolderError(
        "SKILL_BUNDLE_INVALID",
        "The amendment must keep SKILL.md.",
      );
    const body = {
      skillId: note.skillId,
      baseVersionId: current.version.id,
      proposedBump: step,
      changes,
      learning: {
        summary,
        observation: why,
        rationale: why,
        confidence: "low",
        evidence: evidence
          ? [{ kind: "sender", reference: evidence, description: evidence }]
          : [],
        evidenceUnavailableReason: evidence ? null : "not given by the sender",
        validation: checked
          ? [{ kind: "sender", status: "passed", description: checked }]
          : [],
        validationNotRunReason: checked ? null : "not given by the sender",
      },
    };
    const caller = {
      ...provider.caller,
      modelName: model ?? provider.caller.modelName,
    };
    const identityFields = { ...caller, runId: "", sessionId: "", conversationId: "" };
    const requestWith = (identity: unknown) => {
      const key = `folder-amend:${hash(stableJson(identity))}`;
      return folderAmendRequestSchema.safeParse({
        ...body,
        idempotencyKey: key,
        caller: { ...caller, runId: key, sessionId: key, conversationId: key },
        includeResult: true,
      });
    };
    const parsed = requestWith({ workspace, ...body, caller: identityFields });
    if (!parsed.success) {
      const fields = [
        ...new Set(parsed.error.issues.map((issue) => issue.path.join("."))),
      ];
      throw new AmendFolderError(
        "AMEND_ARGUMENT_INVALID",
        `Invalid amendment fields: ${fields.join(", ")}.`,
      );
    }
    const size = Buffer.byteLength(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1, // The fresh MCP client initializes with request 0.
        method: "tools/call",
        params: { name: "skill_amend", arguments: parsed.data },
      }),
    );
    if (size > MCP_REQUEST_LIMIT_BYTES)
      throw new AmendFolderError(
        "AMEND_REQUEST_TOO_LARGE",
        `The amendment request is ${String(size)} bytes and the server limit is ${String(MCP_REQUEST_LIMIT_BYTES)} bytes (4 MiB). Split the changes and try again.`,
      );
    if (options.dryRun) {
      report(
        `Dry run for ${current.version.id}:\n${changes
          .map(({ operation, path }) => `- ${operation} ${JSON.stringify(path)}`)
          .join("\n")}`,
      );
      return;
    }
    if (moved) {
      const latest = await provider.publishedManifest(note.skillId, undefined, signal);
      if (latest.version.id !== current.version.id)
        throw new AmendFolderError(
          "AMEND_BASE_CHANGED",
          `The latest version changed again to ${latest.version.semanticVersion ?? latest.version.id} (${latest.version.id}).`,
        );
    }
    let request: FolderAmendRequest | undefined = parsed.data;
    while (request) {
      signal.throwIfAborted();
      checkDirectory();
      persistPending(dir, pendingPath, { sender, request });
      const rejected = await submit(request, false);
      // The same key would bring the rejected change back; the next one follows from it, so a
      // repeat of this command still finds the change that waits now.
      request = rejected
        ? requestWith({ after: request.idempotencyKey, rejected }).data
        : undefined;
    }
  } catch (error) {
    throw folderError(error);
  }
}
