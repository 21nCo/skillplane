import { requireValue } from "./contracts.js";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { bundleEntrypoint } from "@skillplane/storage";
import type { SkillRetrieveOutput } from "@skillplane/mcp-schema";
import { hash } from "./files.js";
import {
  assertProjectionSupported,
  assertSnapshotInventory,
  verifyResolvedFiles,
  Projections,
  CloudWorkspaceProvider,
  LocalWorkspaceProvider,
  LocalStore,
  Runtime,
  RuntimeError,
  workspaceRepository,
  type WorkspaceRef,
  type AmendRequest,
  type CreateRequest,
  type CloudTransport,
  workspaceKey,
} from "./index.js";
const stores: LocalStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
const request: CreateRequest = {
  slug: "example",
  name: "Example",
  description: "Original immutable description",
  instructions: "Read this document.",
  tags: [],
  assets: [{ path: "references/detail.txt", content: "Details" }],
  visibility: "private",
  idempotencyKey: "create-1",
};
interface CandidateRow {
  reviewId: string;
  state: string;
  base: string | null;
  digest: string;
  expectedUpdatedAt: string;
  reason: string | null;
}
const policyDecision = {
  outcome: "review_required",
  reason: "policy_requires_review",
  matchedRule: null,
};
function candidateResult(row: CandidateRow, semanticVersion: string | null) {
  const published = row.state === "published";
  return {
    review: {
      id: row.reviewId,
      status: published ? "approved" : "pending",
      decisionReason: published ? row.reason : null,
      requestedBy: { actorType: "user", agent: null, model: null },
      policyDecision,
      reviewedAt: published ? row.expectedUpdatedAt : null,
      createdAt: row.expectedUpdatedAt,
      updatedAt: row.expectedUpdatedAt,
    },
    candidate: {
      id: row.reviewId,
      revision: 2,
      semanticVersion,
      state: row.state,
      source: "agent_amendment",
      digest: row.digest,
      baseVersionId: row.base,
      proposedBump: "patch",
      changeSummary: "Amended",
      createdAt: row.expectedUpdatedAt,
      publishedAt: published ? row.expectedUpdatedAt : null,
    },
  };
}
function fixture() {
  const store = new LocalStore(
    realpathSync(mkdtempSync(join(tmpdir(), "cloud-contract-"))),
  );
  stores.push(store);
  const local = LocalWorkspaceProvider.create(store, "Backing fixture");
  const workspace: Extract<
    WorkspaceRef,
    {
      provider: "cloud";
    }
  > = {
    provider: "cloud",
    profile: "work",
    endpoint: "https://mcp.example.com/mcp",
    id: local.workspace.id,
  };
  const calls: string[] = [];
  const listArgs: Record<string, unknown>[] = [];
  const transport: CloudTransport = {
    async call(name, args) {
      calls.push(name);
      const skillId =
        (
          args.skill as
            | {
                id: string;
              }
            | undefined
        )?.id ?? String(args.skillId ?? "");
      if (name === "skill_create") {
        const input = { ...args };
        delete input.workspace;
        delete input.caller;
        const result = await local.create(input as CreateRequest);
        const snapshot = await local.retrieve(result.skillId);
        const now = snapshot.version.createdAt;
        return {
          requestId: "request",
          skill: {
            id: result.skillId,
            workspaceId: workspace.id,
            workspaceSlug: "work",
            slug: snapshot.bundle.skill.slug,
            name: snapshot.bundle.skill.name,
            description: snapshot.bundle.skill.description,
            tags: snapshot.bundle.skill.tags,
            visibility: "private",
            currentVersion: { id: result.versionId, semanticVersion: "1.0.0" },
            archivedAt: null,
            createdAt: now,
            updatedAt: now,
          },
          version: {
            id: result.versionId,
            revision: 1,
            semanticVersion: "1.0.0",
            state: "published",
            source: "human",
            digest: snapshot.bundle.digest,
            baseVersionId: null,
            proposedBump: null,
            changeSummary: "Created",
            createdAt: now,
            publishedAt: now,
          },
        };
      }
      if (name === "skills_list") {
        listArgs.push(args);
        return {
          requestId: "request",
          workspace: { id: workspace.id, slug: "work", name: "Work", kind: "personal" },
          skills: await Promise.all(
            // The server lists only skills unless the caller selects a kind.
            (await local.list())
              .filter((s) => s.kind === (args.kind ?? "skill"))
              .map(async (s) => {
                const v = (await local.retrieve(s.id)).version;
                return {
                  id: s.id,
                  workspaceId: workspace.id,
                  workspaceSlug: "work",
                  slug: s.slug,
                  name: s.name,
                  summary: s.description,
                  tags: [],
                  visibility: "private",
                  ...(s.kind === "instructions" ? { kind: s.kind } : {}),
                  currentVersion: { id: v.id, semanticVersion: v.semanticVersion },
                  archivedAt: null,
                  updatedAt: v.createdAt,
                };
              }),
          ),
          nextCursor: null,
        };
      }
      if (name === "skill_amend") {
        const input = { ...args };
        delete input.caller;
        const result = await local.amend(input as AmendRequest);
        const row = requireValue(
          ((await local.candidates(skillId)) as CandidateRow[]).find(
            (c) => c.reviewId === result.versionId,
          ),
        );
        return {
          requestId: "request",
          skillId,
          baseVersionId: input.baseVersionId,
          candidate: {
            id: result.versionId,
            revision: 2,
            state: "candidate",
            semanticVersion: null,
            digest: row.digest,
            proposedBump: input.proposedBump,
            createdAt: row.expectedUpdatedAt,
            publishedAt: null,
          },
          review: { id: result.versionId, status: "pending" },
          policyDecision,
          autoPublished: false,
        };
      }
      if (name === "skill_candidates_list")
        return {
          requestId: "request",
          skillId,
          candidates: ((await local.candidates(skillId)) as CandidateRow[]).map((c) =>
            candidateResult(c, null),
          ),
          nextCursor: null,
        };
      if (name === "skill_candidate_approve") {
        const published = await local.decide(
          skillId,
          String(args.reviewId),
          String(args.expectedUpdatedAt),
          true,
          String(args.reason),
          String(args.idempotencyKey),
        );
        return {
          requestId: "request",
          skillId,
          result: candidateResult(
            {
              reviewId: published.id,
              state: published.state,
              base: null,
              digest: published.digest,
              expectedUpdatedAt: published.createdAt,
              reason: String(args.reason),
            },
            published.semanticVersion,
          ),
        };
      }
      const selected = args.version as
        | {
            versionId?: string;
          }
        | undefined;
      const snapshot = await local.retrieve(skillId, selected?.versionId);
      const version = snapshot.version;
      const bundle = snapshot.bundle;
      if (name === "skill_versions_list")
        return {
          requestId: "request",
          skillId,
          versions: (await local.versions(skillId)).map((v) => ({
            ...v,
            revision: 1,
            source: "human",
            baseVersionId: null,
            proposedBump: null,
            changeSummary: "Initial version",
            learningSummary: null,
            authorType: "user",
            publishedAt: v.createdAt,
          })),
          nextCursor: null,
        };
      if (name === "skill_retrieve")
        return {
          requestId: "request",
          skill: {
            ...snapshot.skill,
            description: "Mutable catalog description",
            workspaceId: workspace.id,
            workspaceSlug: "work",
            tags: [],
            visibility: "private",
          },
          version: {
            ...version,
            revision: 1,
            byteSize: bundle.bytes.length,
            manifest: bundle.manifest,
            publishedAt: version.createdAt,
          },
          instructions: new TextDecoder().decode(
            bundle.files.get(bundleEntrypoint(bundle.skill)),
          ),
          files: bundle.manifest.files,
          context: null,
        };
      if (name === "skill_asset_retrieve") {
        const path = String(args.path);
        const entry = requireValue(bundle.manifest.files.find((f) => f.path === path));
        return {
          requestId: "request",
          skillId,
          versionId: version.id,
          path,
          mediaType: entry.mediaType,
          byteSize: entry.byteSize,
          sha256: entry.sha256,
          bundleDigest: version.digest,
          delivery: "text",
          text: new TextDecoder().decode(bundle.files.get(path)),
        };
      }
      if (name === "skill_usage_report")
        return {
          requestId: "request",
          acceptedId: (
            args.event as {
              id: string;
            }
          ).id,
          confidence: "reported",
          coverage:
            "Client-reported event; disconnected embedded use is unobservable. Success is not inferred.",
        };
      throw new Error(`Unexpected call ${name}`);
    },
    async download() {
      throw new Error("No download expected");
    },
  };
  return {
    local,
    store,
    workspace,
    transport,
    calls,
    listArgs,
    cloud: new CloudWorkspaceProvider(workspace, transport),
  };
}

it("rejects a substituted published version before fetching files", async () => {
  const { local, cloud, calls } = fixture();
  await local.create(request);
  const signal = new AbortController().signal;
  await expect(
    cloud.fetchPublishedManifest(request.slug, "2.0.0", signal),
  ).rejects.toMatchObject({ code: "WORKSPACE_MISMATCH" });
  expect(calls).toEqual(["skills_list", "skill_retrieve"]);
});

it("uses the same cancellation signal for listing and reading the manifest", async () => {
  const { local, workspace, transport } = fixture();
  await local.create(request);
  const controller = new AbortController();
  const reason = new Error("test-cancelled");
  const calls: string[] = [];
  const cloud = new CloudWorkspaceProvider(workspace, {
    async call(name, args, signal) {
      expect(signal).toBe(controller.signal);
      calls.push(name);
      const result = await transport.call(name, args, signal);
      controller.abort(reason);
      return result;
    },
    download: transport.download,
  });
  await expect(
    cloud.fetchPublishedManifest(request.slug, undefined, controller.signal),
  ).rejects.toBe(reason);
  expect(calls).toEqual(["skills_list"]);
});

// McpTransport's error for a base server whose strict skills_list input
// schema rejects the kind argument (MCPFN_INVALID_ARGUMENTS in text content).
const rejection = (property: string) =>
  new RuntimeError(
    "CLOUD_REQUEST_REJECTED",
    JSON.stringify([
      {
        type: "text",
        text: JSON.stringify({
          ok: false,
          error: {
            code: "MCPFN_INVALID_ARGUMENTS",
            message: "Invalid arguments",
            details: {
              lifecycleStage: "input-validation",
              issues: [
                {
                  path: "/",
                  instancePath: "/",
                  schemaPath: "#/additionalProperties",
                  keyword: "additionalProperties",
                  message: `must not have unknown property "${property}"`,
                  rejectedProperty: property,
                },
              ],
            },
          },
        }),
      },
    ]),
  );
// Change just the DOS time in each local and central header of a canonical ZIP.
function archiveAtTime(bytes: Uint8Array, time: number) {
  const zip = Buffer.from(bytes);
  const end = zip.length - 22;
  let central = zip.readUInt32LE(end + 16);
  while (central < end) {
    expect(zip.readUInt32LE(central)).toBe(0x02014b50);
    const local = zip.readUInt32LE(central + 42);
    expect(zip.readUInt32LE(local)).toBe(0x04034b50);
    zip.writeUInt16LE(time, local + 10);
    zip.writeUInt16LE(time, central + 12);
    central += 46 + zip.readUInt16LE(central + 28);
  }
  return zip;
}

async function publishedFixture(time: number, input = request) {
  const { local, cloud, workspace, transport, calls } = fixture();
  onTestFinished(() => rmSync(local.store.root, { recursive: true, force: true }));
  const { skillId, versionId } = await local.create(input);
  const original = await local.retrieve(skillId);
  const bytes = archiveAtTime(original.bundle.bytes, time);
  const digest = `sha256:${hash(bytes)}` as const;
  const manifest = { ...original.bundle.manifest, digest };
  const bundle = { ...original.bundle, bytes, digest, manifest };
  const version = { ...original.version, digest };
  local.retrieve = async () => ({ ...original, version, bundle });
  local.versions = async () => [version];
  // The hosted server returns the exact text, including a leading BOM.
  const exact = (path: string) =>
    new TextDecoder("utf-8", { ignoreBOM: true }).decode(bundle.files.get(path));
  const call = transport.call.bind(transport);
  transport.call = async (name, args) => {
    const result = (await call(name, args)) as object;
    if (name === "skill_retrieve")
      return { ...result, instructions: exact(bundleEntrypoint(bundle.skill)) };
    if (name === "skill_asset_retrieve")
      return { ...result, text: exact(String(args.path)) };
    return result;
  };

  // Keep the client empty even when the server fixture uses the current ZIP.
  const store = new LocalStore(join(local.store.root, "client"));
  stores.push(store);
  const runtime = new Runtime(store, () => cloud);
  const project = join(local.store.root, "project");
  mkdirSync(project);
  runtime.configure(project, {
    formatVersion: 1,
    primary: workspace,
    targets: [{ adapter: "generic", directory: "out" }],
  });
  return {
    store,
    runtime,
    project,
    cloud,
    transport,
    calls,
    original,
    bundle,
    version,
    cacheKey: `cache:${workspaceKey(workspace)}:${skillId}:${versionId}`,
  };
}

describe("immutable cloud archive reads", () => {
  it.each([0, (5 << 11) | (30 << 5)])(
    "preserves ZIP time %i through sync, live resolution and offline reads",
    async (time) => {
      const { store, runtime, project, calls, original, bundle, version, cacheKey } =
        await publishedFixture(time);
      expect(original.bundle.digest === bundle.digest).toBe(time !== 0);
      const record = requireValue((await runtime.sync(project))[0]);
      expect(record.digest).toBe(bundle.digest);
      expect(store.get(cacheKey)).toMatchObject({ digest: bundle.digest, version });
      expect(readFileSync(store.bundlePath(bundle.digest))).toEqual(bundle.bytes);
      expect(
        readFileSync(join(record.path, "snapshot", "references/detail.txt"), "utf8"),
      ).toBe("Details");
      await expect(
        runtime.resolve(record.id, { liveOnly: true }),
      ).resolves.toMatchObject({ source: "live-cli", version, useEmbedded: true });
      calls.length = 0;
      await expect(
        runtime.resolve(record.id, { cacheOnly: true }),
      ).resolves.toMatchObject({ source: "cached-cli", version, useEmbedded: true });
      expect(calls).toEqual([]);
      const cached = await store.bundle(bundle.digest);
      expect(cached.manifest).toEqual(bundle.manifest);
      expect(Buffer.from(cached.bytes)).toEqual(bundle.bytes);
      if (time === 0) {
        expect(existsSync(store.bundlePath(original.bundle.digest))).toBe(false);
        writeFileSync(store.bundlePath(bundle.digest), original.bundle.bytes);
        await expect(store.bundle(bundle.digest)).rejects.toThrow("DIGEST_MISMATCH");
      }
    },
  );

  it("rejects a different ZIP time even with its own matching digest", async () => {
    const { runtime, store, project, bundle } = await publishedFixture(1 << 11);
    await expect(runtime.sync(project)).rejects.toThrow("DIGEST_MISMATCH");
    expect(store.entries("cache:")).toEqual([]);
    expect(store.entries("projection:")).toEqual([]);
    store.putBundle(bundle);
    await expect(store.bundle(bundle.digest)).rejects.toThrow("DIGEST_MISMATCH");
  });

  it.each([0, (5 << 11) | (30 << 5)])(
    "keeps BOM bytes in both inline files for ZIP time %i",
    async (time) => {
      const instructions = "\uFEFF# Test\n";
      const path = "references/detail.txt";
      const content = "\uFEFFDetails";
      const { runtime, project, store, bundle } = await publishedFixture(time, {
        ...request,
        instructions,
        assets: [{ path, content }],
      });
      const record = requireValue((await runtime.sync(project))[0]);
      await runtime.resolve(record.id, { cacheOnly: true });
      const cached = await store.bundle(bundle.digest);
      expect(cached.files.get("SKILL.md")).toEqual(
        new TextEncoder().encode(instructions),
      );
      expect(cached.files.get(path)).toEqual(new TextEncoder().encode(content));
    },
  );

  it.each(["digest", "semanticVersion", "createdAt", "state"])(
    "rejects conflicting %s before an asset outage can trigger cache fallback",
    async (field) => {
      const { runtime, project, calls, transport, original } =
        await publishedFixture(0);
      const record = requireValue((await runtime.sync(project))[0]);
      calls.length = 0;
      const call = transport.call.bind(transport);
      transport.call = async (name, args) => {
        const result = await call(name, args);
        if (name === "skill_asset_retrieve")
          throw new RuntimeError("CLOUD_UNAVAILABLE");
        if (name !== "skill_retrieve") return result;
        const output = structuredClone(result as SkillRetrieveOutput);
        if (field === "digest") {
          output.version.digest = original.bundle.digest;
          output.version.manifest.digest = original.bundle.digest;
        } else if (field === "semanticVersion") {
          output.version.semanticVersion = "9.0.0";
        } else if (field === "state") {
          output.version.state = "draft";
        } else output.version.createdAt = "2000-01-01T00:00:00.000Z";
        return output;
      };
      await expect(runtime.resolve(record.id)).rejects.toThrow(
        field === "digest" ? "DIGEST_MISMATCH" : "SNAPSHOT_IDENTITY_MISMATCH",
      );
      expect(calls).toContain("skill_retrieve");
      expect(calls).not.toContain("skill_asset_retrieve");
    },
  );

  it("keeps a pinned digest when history and retrieval both change ZIP encoding", async () => {
    const { runtime, project, store, version, bundle, original, cacheKey, calls } =
      await publishedFixture(0);
    const context = runtime.project(project);
    requireValue(context.targets[0]).policy = {
      mode: "pinned",
      version: { kind: "pinned", id: version.id },
    };
    runtime.configure(project, context);
    const record = requireValue((await runtime.sync(project))[0]);
    store.delete(cacheKey);
    calls.length = 0;
    version.digest = original.bundle.digest;
    Object.assign(bundle, original.bundle);
    await expect(runtime.resolve(record.id)).rejects.toThrow("DIGEST_MISMATCH");
    await expect(runtime.sync(project)).rejects.toThrow("DIGEST_MISMATCH");
    expect(calls).not.toContain("skill_retrieve");
    expect(store.get(cacheKey)).toBeUndefined();
    expect(runtime.projections.get(record.id)).toEqual(record);
    store.putBundle(original.bundle);
    store.set(cacheKey, {
      workspace: record.workspace,
      skill: record.skill,
      version,
      digest: version.digest,
    });
    await expect(runtime.resolve(record.id, { cacheOnly: true })).rejects.toThrow(
      "DIGEST_MISMATCH",
    );
    expect(store.get(`refresh:${record.id}`)).toBeUndefined();
  });

  it("protects an already cached version before its first projection", async () => {
    const { runtime, project, store, cloud, original, cacheKey, calls } =
      await publishedFixture(0);
    const cached = { ...original, workspace: cloud.workspace };
    runtime.observeRead(cached, "test");
    await expect(runtime.sync(project)).rejects.toThrow("DIGEST_MISMATCH");
    expect(calls).not.toContain("skill_retrieve");
    expect(store.entries("projection:")).toEqual([]);
    expect(store.get(cacheKey)).toMatchObject({ digest: original.bundle.digest });
  });

  it("preflights sigma aliases only on Darwin and rejects incomplete inventories", async () => {
    const { bundle } = await publishedFixture(0, {
      ...request,
      assets: [
        { path: "assets/σ.txt", content: "one" },
        { path: "assets/ς.txt", content: "two" },
      ],
    });
    expect(() => assertProjectionSupported(bundle, "darwin")).toThrow(
      expect.objectContaining({ code: "PROJECTION_COLLISION" }),
    );
    expect(() => assertProjectionSupported(bundle, "linux")).not.toThrow();
    expect(() => assertProjectionSupported(bundle, "win32")).not.toThrow();
    const files = Object.fromEntries(
      bundle.manifest.files.map((file) => [`snapshot/${file.path}`, file.sha256]),
    );
    assertSnapshotInventory(bundle, files, "snapshot/");
    delete files["snapshot/assets/ς.txt"];
    expect(() => assertSnapshotInventory(bundle, files, "snapshot/")).toThrow(
      "PROJECTION_DIVERGED",
    );
    files["snapshot/assets/ς.txt"] = hash("wrong bytes");
    expect(() => assertSnapshotInventory(bundle, files, "snapshot/")).toThrow(
      "PROJECTION_DIVERGED",
    );
  });

  it("protects a swapped projection from conflicting reads before recovery", async () => {
    const { project, store, cloud, original, cacheKey, runtime, version } =
      await publishedFixture(0);
    const snapshot = await cloud.retrieve(original.skill.id);
    const interrupted = new Projections(store, (point) => {
      if (point === "after-swap") throw new Error("interrupted");
    });
    const target = requireValue(runtime.project(project).targets[0]);
    expect(() => interrupted.sync(snapshot, target, project)).toThrow("interrupted");
    expect(() =>
      runtime.observeRead({ ...original, workspace: cloud.workspace }, "test"),
    ).toThrow("DIGEST_MISMATCH");
    expect(store.get(cacheKey)).toBeUndefined();
    expect(runtime.projections.recover()).toHaveLength(1);
    expect(store.get(cacheKey)).toMatchObject({ digest: version.digest });
    expect(store.entries("journal:")).toEqual([]);
  });

  it("checks the cached digest again before swapping the projection", async () => {
    const { project, store, cloud, original, cacheKey, runtime } =
      await publishedFixture(0);
    const snapshot = await cloud.retrieve(original.skill.id);
    const racing = new Projections(store, (point) => {
      if (point === "before-swap")
        runtime.observeRead({ ...original, workspace: cloud.workspace }, "test");
    });
    const target = requireValue(runtime.project(project).targets[0]);
    expect(() => racing.sync(snapshot, target, project)).toThrow("DIGEST_MISMATCH");
    expect(store.get(cacheKey)).toMatchObject({ digest: original.bundle.digest });
    expect(store.entries("projection:")).toEqual([]);
    expect(existsSync(join(project, "out", snapshot.skill.slug))).toBe(false);
  });

  it("accepts decomposed listings and ignores unrelated files during resolve", async () => {
    const { bundle, project } = await publishedFixture(0, {
      ...request,
      assets: [{ path: "assets/café.txt", content: "one" }],
    });
    const files = Object.fromEntries(
      bundle.manifest.files.map((file) => [file.path.normalize("NFD"), file.sha256]),
    );
    assertSnapshotInventory(bundle, files);
    files["assets/café.txt"] = hash("one");
    expect(() => assertSnapshotInventory(bundle, files)).toThrow("PROJECTION_DIVERGED");
    mkdirSync(join(project, "assets"));
    for (const [path, bytes] of bundle.files) writeFileSync(join(project, path), bytes);
    writeFileSync(join(project, "assets", ".skillplane-write-test"), "temporary");
    writeFileSync(join(project, ".DS_Store"), "unrelated");
    verifyResolvedFiles(bundle, project);
    writeFileSync(join(project, "assets", "café.txt"), "changed");
    expect(() => verifyResolvedFiles(bundle, project)).toThrow("PROJECTION_DIVERGED");
  });

  it("checks the selected history entry on sync and live reads", async () => {
    const { runtime, store, project, cloud, version, cacheKey } =
      await publishedFixture(0);
    const listed = { ...version };
    cloud.versions = async () => [listed];
    listed.digest = `sha256:${"0".repeat(64)}`;
    await expect(runtime.sync(project)).rejects.toThrow("DIGEST_MISMATCH");
    expect(store.get(cacheKey)).toBeUndefined();
    expect(store.entries("projection:")).toEqual([]);
    listed.digest = version.digest;
    listed.semanticVersion = "2.0.0";
    await expect(runtime.sync(project)).rejects.toThrow("SNAPSHOT_IDENTITY_MISMATCH");
    expect(store.get(cacheKey)).toBeUndefined();
    listed.semanticVersion = version.semanticVersion;
    const record = requireValue((await runtime.sync(project))[0]);
    store.delete(cacheKey);
    listed.digest = `sha256:${"0".repeat(64)}`;
    await expect(runtime.resolve(record.id)).rejects.toThrow("DIGEST_MISMATCH");
    expect(store.get(cacheKey)).toBeUndefined();
  });

  it.each([
    "skill",
    "version",
    "entrypoint",
    "duplicate",
    "extra file",
    "manifest",
    "size",
    "asset",
    "asset metadata",
    "skill.json",
    "digest",
  ])("refuses a mismatched %s before caching or projecting", async (fault) => {
    const {
      runtime,
      store,
      project,
      transport,
      bundle,
      version: published,
    } = await publishedFixture(0);
    // Publish the same incorrect digest consistently in every response.
    if (fault === "digest") {
      published.digest = `sha256:${"0".repeat(64)}`;
      bundle.manifest.digest = published.digest;
    }
    const call = transport.call.bind(transport);
    const json = Buffer.from(requireValue(bundle.files.get("skill.json"))).toString();
    // Valid JSON with unchanged semantics but different bytes and a matching
    // descriptor. Regenerating skill.json alone would hide the change.
    const altered = json.trimEnd() + " ";
    transport.call = async (name, args) => {
      const result = await call(name, args);
      if (name === "skill_asset_retrieve") {
        if (fault === "asset") return { ...(result as object), text: "Changed" };
        if (fault === "asset metadata")
          return { ...(result as object), mediaType: "test/other" };
        if (fault === "skill.json" && args.path === "skill.json")
          return { ...(result as object), text: altered, sha256: hash(altered) };
      }
      if (name !== "skill_retrieve") return result;
      const output = structuredClone(result as SkillRetrieveOutput);
      const { version, files } = output;
      if (fault === "skill") output.skill.id = "skill:other";
      if (fault === "version") version.id = "version:other";
      if (fault === "entrypoint") output.instructions = "Changed";
      if (fault === "duplicate") files.push(requireValue(files[0]));
      if (fault === "extra file")
        output.files = [
          ...files,
          { ...requireValue(files[0]), path: "references/extra.txt" },
        ];
      if (fault === "manifest") version.manifest.expandedByteSize++;
      if (fault === "size") version.byteSize++;
      if (fault === "skill.json") {
        requireValue(files.find((file) => file.path === "skill.json")).sha256 =
          hash(altered);
        version.manifest.files = files;
      }
      return output;
    };
    await expect(runtime.sync(project)).rejects.toMatchObject({
      code: ["skill", "version"].includes(fault)
        ? "WORKSPACE_MISMATCH"
        : "DIGEST_MISMATCH",
    });
    expect(store.entries("cache:")).toEqual([]);
    expect(store.entries("projection:")).toEqual([]);
    expect(existsSync(store.bundlePath(bundle.digest))).toBe(false);
    expect(existsSync(join(project, "out", request.slug))).toBe(false);
  });

  it("keeps the trust gate ahead of caching a historical skill", async () => {
    const { runtime, store, project } = await publishedFixture(0, {
      ...request,
      assets: [{ path: "scripts/run.sh", content: "echo test" }],
    });
    await expect(runtime.sync(project)).rejects.toMatchObject({
      code: "TRUST_APPROVAL_REQUIRED",
    });
    expect(store.entries("cache:")).toEqual([]);
    expect(store.entries("projection:")).toEqual([]);
  });
});

describe("cloud provider transport contract", () => {
  it("rebuilds an instructions document from its AGENTS.md entrypoint", async () => {
    const { local, cloud, calls, listArgs } = fixture();
    const created = await local.create({
      ...request,
      kind: "instructions",
      assets: [],
      instructions: "# Agents\n\nRun the tests.\n",
    });
    const snapshot = await cloud.retrieve(created.skillId);
    expect(snapshot.skill.kind).toBe("instructions");
    expect(snapshot.bundle.digest).toBe(
      (await local.retrieve(created.skillId)).bundle.digest,
    );
    expect(calls.filter((name) => name === "skill_asset_retrieve")).toHaveLength(1);
    // The default listing stays skills-only and sends no kind argument.
    expect(await cloud.list()).toEqual([]);
    expect(listArgs.every((args) => args.kind === undefined)).toBe(true);
    expect((await cloud.list("instructions")).map((item) => item.id)).toEqual([
      created.skillId,
    ]);
    expect(listArgs.at(-1)?.kind).toBe("instructions");
  });
  it("reviews instructions documents through ID-only lifecycle operations", async () => {
    const { cloud, listArgs, workspace } = fixture();
    const document = "# Agents\n\nRun the tests.\n";
    const created = await cloud.create({
      ...request,
      kind: "instructions",
      assets: [],
      instructions: document,
    });
    const amended = await cloud.amend({
      skillId: created.skillId,
      baseVersionId: created.versionId,
      proposedBump: "minor",
      idempotencyKey: "amend-instructions",
      changes: [
        {
          operation: "replace",
          path: "AGENTS.md",
          expectedSha256: createHash("sha256").update(document).digest("hex"),
          content: `${document}\nKeep PRs small.\n`,
        },
      ],
      learning: {
        summary: "Ask for small PRs",
        observation: "Large PRs stalled review",
        rationale: "Smaller changes review faster",
        confidence: "high",
        evidence: [],
        evidenceUnavailableReason: "Editorial update",
        validation: [],
        validationNotRunReason: "No executable change",
      },
    });
    expect((await cloud.versions(created.skillId)).map((v) => v.id)).toContain(
      created.versionId,
    );
    const [candidate] = (await cloud.candidates(created.skillId)) as {
      review: { id: string; updatedAt: string };
    }[];
    expect(candidate?.review.id).toBe(amended.versionId);
    const decision = (await cloud.decide(
      created.skillId,
      amended.versionId,
      candidate?.review.updatedAt ?? "",
      true,
      "Clearer guidance",
      "approve-instructions",
    )) as { result: { candidate: { state: string; semanticVersion: string } } };
    expect(decision.result.candidate).toMatchObject({
      state: "published",
      semanticVersion: "1.1.0",
    });
    const snapshot = await cloud.retrieve(created.skillId);
    expect(snapshot.skill.kind).toBe("instructions");
    expect(snapshot.version.id).toBe(amended.versionId);
    // Membership checks the exact workspace across both kinds.
    expect(listArgs.map((args) => args.kind)).toContain("instructions");
    await expect(cloud.candidates("skill:missing")).rejects.toThrow("SKILL_NOT_FOUND");
    // Projection, sync and usage membership stay skills-only.
    expect(await cloud.list()).toEqual([]);
    await expect(
      cloud.reportUsage({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        type: "skill_invoked_observed",
        workspace: (await import("./contracts.js")).workspaceKey(workspace),
        skillId: created.skillId,
        versionId: amended.versionId,
        projectionId: null,
        installationId: randomUUID(),
        agent: "codex",
        model: "unknown",
        modelTrust: "caller-declared",
        sessionId: null,
        delivery: "live-cli",
        freshness: "verified",
        confidence: "observed",
        evidence: null,
      }),
    ).rejects.toThrow("SKILL_NOT_FOUND");
  });
  it("syncs a published cloud instructions document read as primary or mount", async () => {
    const { local, cloud, store, workspace } = fixture();
    const document = "# Agents\n\nRun the tests.\n";
    const created = await local.create({
      ...request,
      slug: "agents",
      kind: "instructions",
      assets: [],
      instructions: document,
    });
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cloud-instructions-")));
    const runtime = new Runtime(store, (ref) =>
      ref.provider === "cloud" ? cloud : new LocalWorkspaceProvider(store, ref.id),
    );
    const primary = join(root, "primary");
    const mounted = join(root, "mounted");
    mkdirSync(primary);
    mkdirSync(mounted);
    runtime.configure(primary, {
      formatVersion: 1,
      primary: workspace,
      instructions: [
        {
          adapter: "generic",
          path: join(root, "out", "AGENTS.md"),
          artifact: "agents",
        },
      ],
    });
    const synced = await runtime.syncTargets(primary);
    expect(synced.instructions.map((r) => [r.skill.id, r.workspace])).toEqual([
      [created.skillId, workspace],
    ]);
    expect(readFileSync(join(root, "out", "AGENTS.md"), "utf8")).toBe(document);
    // Offline, doctor resolves the cloud name from the identity sync recorded,
    // and only while the catalog configuration is unchanged.
    const doctor = async (online: boolean) =>
      (
        (await runtime.doctor(online, primary)) as {
          instructions: { state: string; fileState?: string }[];
        }
      ).instructions;
    expect(await doctor(false)).toEqual([
      expect.objectContaining({ state: "in-sync" }),
    ]);
    // A configuration-only refusal holds offline too, whatever was recorded.
    const synced1 = runtime.project(primary);
    runtime.configure(primary, {
      ...synced1,
      instructions: [...(synced1.instructions ?? []), ...(synced1.instructions ?? [])],
    });
    const duplicate = expect.objectContaining({
      state: "PROJECTION_COLLISION",
      fileState: "in-sync",
    });
    expect(await doctor(false)).toEqual([duplicate]);
    expect(await doctor(true)).toEqual([duplicate]);
    await expect(runtime.syncTargets(primary)).rejects.toMatchObject({
      code: "PROJECTION_COLLISION",
    });
    runtime.configure(primary, synced1);
    expect(await doctor(false)).toEqual([
      expect.objectContaining({ state: "in-sync" }),
    ]);
    runtime.configure(primary, {
      ...runtime.project(primary),
      aliases: { [`${workspaceKey(workspace)}/${created.skillId}`]: "agents" },
    });
    expect(await doctor(false)).toEqual([
      expect.objectContaining({ state: "unverified", fileState: "in-sync" }),
    ]);
    expect(await doctor(true)).toEqual([expect.objectContaining({ state: "in-sync" })]);
    // A namespaced mount and a qualified alias name the same document.
    const own = LocalWorkspaceProvider.create(store, "Own");
    runtime.configure(mounted, {
      formatVersion: 1,
      primary: own.workspace,
      mounts: [{ workspace, namespace: "work" }],
      aliases: { [`${workspaceKey(workspace)}/${created.skillId}`]: "team-agents" },
      instructions: [
        {
          adapter: "generic",
          path: join(root, "out", "AGENTS.md"),
          artifact: "team-agents",
        },
        {
          adapter: "generic",
          path: join(root, "copy", "AGENTS.md"),
          artifact: "team-agents",
        },
      ],
    });
    await runtime.syncTargets(mounted);
    expect(readFileSync(join(root, "copy", "AGENTS.md"), "utf8")).toBe(document);
    runtime.configure(mounted, {
      ...runtime.project(mounted),
      aliases: {},
      instructions: [
        {
          adapter: "generic",
          path: join(root, "copy", "AGENTS.md"),
          artifact: "work-agents",
        },
      ],
    });
    await runtime.syncTargets(mounted);
    expect(readFileSync(join(root, "copy", "AGENTS.md"), "utf8")).toBe(document);
    rmSync(root, { recursive: true, force: true });
  });
  it("decides a local name offline and trusts a recorded name only while local workspaces agree", async () => {
    const { cloud, store, workspace } = fixture();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cloud-offline-")));
    const own = LocalWorkspaceProvider.create(store, "Own");
    // Hiding a document from its local workspace stands in for deleting it.
    const hidden = new Set<string>();
    const runtime = new Runtime(store, (ref) => {
      if (ref.provider === "cloud") return cloud;
      const provider = new LocalWorkspaceProvider(store, ref.id);
      const list = provider.list.bind(provider);
      provider.list = async (kind) =>
        (await list(kind)).filter((skill) => !hidden.has(skill.id));
      return provider;
    });
    const created = await own.create({
      ...request,
      slug: "agents",
      kind: "instructions",
      assets: [],
      instructions: "# Agents\n",
    });
    const project = join(root, "project");
    mkdirSync(project);
    runtime.configure(project, {
      formatVersion: 1,
      primary: own.workspace,
      mounts: [{ workspace }],
      collisions: "precedence",
      instructions: [
        {
          adapter: "generic",
          path: join(root, "out", "AGENTS.md"),
          artifact: "agents",
        },
      ],
    });
    await runtime.syncTargets(project);
    const doctor = async (online: boolean) =>
      (
        (await runtime.doctor(online, project)) as {
          instructions: { state: string; fileState?: string }[];
        }
      ).instructions;
    const unverified = [
      expect.objectContaining({ state: "unverified", fileState: "in-sync" }),
    ];
    // The local primary decides the name under precedence, recorded or not.
    store.delete(`instruction-claims:${project}`);
    expect(await doctor(false)).toEqual([
      expect.objectContaining({ state: "in-sync" }),
    ]);
    // Under the error policy a cloud document could still collide with it.
    runtime.configure(project, { ...runtime.project(project), collisions: "error" });
    expect(await doctor(false)).toEqual(unverified);
    await runtime.syncTargets(project);
    expect(await doctor(false)).toEqual([
      expect.objectContaining({ state: "in-sync" }),
    ]);
    // A recorded local document the workspace no longer holds is not trusted.
    hidden.add(created.skillId);
    expect(await doctor(false)).toEqual(unverified);
    const missing = [
      expect.objectContaining({
        state: "INSTRUCTIONS_NOT_FOUND",
        fileState: "in-sync",
      }),
    ];
    expect(await doctor(true)).toEqual(missing);
    await expect(runtime.syncTargets(project)).rejects.toMatchObject({
      code: "INSTRUCTIONS_NOT_FOUND",
    });
    runtime.configure(project, {
      ...runtime.project(project),
      collisions: "precedence",
    });
    expect(await doctor(false)).toEqual(unverified);
    rmSync(root, { recursive: true, force: true });
  });

  it("trusts a recorded cloud name offline that shadows a later local one under precedence", async () => {
    const { local, cloud, store, workspace } = fixture();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cloud-shadow-")));
    const runtime = new Runtime(store, (ref) =>
      ref.provider === "cloud" ? cloud : new LocalWorkspaceProvider(store, ref.id),
    );
    const document = { ...request, slug: "agents", kind: "instructions" as const };
    await local.create({ ...document, assets: [], instructions: "# Cloud\n" });
    const later = LocalWorkspaceProvider.create(store, "Later");
    await later.create({ ...document, assets: [], instructions: "# Local\n" });
    const project = join(root, "project");
    mkdirSync(project);
    const path = join(root, "out", "AGENTS.md");
    runtime.configure(project, {
      formatVersion: 1,
      primary: workspace,
      mounts: [{ workspace: later.workspace }],
      collisions: "precedence",
      instructions: [{ adapter: "generic", path, artifact: "agents" }],
    });
    await runtime.syncTargets(project);
    expect(readFileSync(path, "utf8")).toBe("# Cloud\n");
    const states = async () =>
      (
        (await runtime.doctor(false, project)) as {
          instructions: { state: string }[];
        }
      ).instructions.map((row) => row.state);
    expect(await states()).toEqual(["in-sync"]);
    rmSync(root, { recursive: true, force: true });
  });

  it("does not trust a recorded cloud name offline when its mount may follow a local holder", async () => {
    const { local, cloud, store, workspace } = fixture();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cloud-repeat-")));
    const runtime = new Runtime(store, (ref) =>
      ref.provider === "cloud" ? cloud : new LocalWorkspaceProvider(store, ref.id),
    );
    const document = { ...request, kind: "instructions" as const, assets: [] };
    await local.create({ ...document, slug: "agents", instructions: "# Cloud\n" });
    const later = LocalWorkspaceProvider.create(store, "Later");
    const project = join(root, "project");
    mkdirSync(project);
    runtime.configure(project, {
      formatVersion: 1,
      primary: workspace,
      mounts: [{ workspace: later.workspace }, { workspace, namespace: "work" }],
      collisions: "precedence",
      instructions: [
        {
          adapter: "generic",
          path: join(root, "out", "AGENTS.md"),
          artifact: "work-agents",
        },
      ],
    });
    await runtime.syncTargets(project);
    // The local workspace now holds the name ahead of the namespaced mount.
    await later.create({ ...document, slug: "work-agents", instructions: "# Local\n" });
    const doctor = async (online: boolean) =>
      (
        (await runtime.doctor(online, project)) as {
          instructions: { state: string }[];
        }
      ).instructions.map((row) => row.state);
    expect(await doctor(false)).toEqual(["unverified"]);
    expect(await doctor(true)).toEqual(["not-synced"]);
    rmSync(root, { recursive: true, force: true });
  });

  it("reports an unrecorded cloud target offline as unverified with its file state", async () => {
    const { local, cloud, store, workspace } = fixture();
    await local.create({
      ...request,
      slug: "agents",
      kind: "instructions",
      assets: [],
      instructions: "# Agents\n",
    });
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cloud-unrecorded-")));
    const runtime = new Runtime(store, (ref) =>
      ref.provider === "cloud" ? cloud : new LocalWorkspaceProvider(store, ref.id),
    );
    const project = join(root, "project");
    mkdirSync(project);
    mkdirSync(join(root, "mine"));
    writeFileSync(join(root, "mine", "AGENTS.md"), "mine\n");
    runtime.configure(project, {
      formatVersion: 1,
      primary: workspace,
      instructions: [
        {
          adapter: "generic",
          path: join(root, "absent", "AGENTS.md"),
          artifact: "agents",
        },
        {
          adapter: "generic",
          path: join(root, "mine", "AGENTS.md"),
          artifact: "agents",
        },
      ],
    });
    const doctor = async (online: boolean) =>
      (
        (await runtime.doctor(online, project)) as {
          instructions: { state: string; fileState?: string }[];
        }
      ).instructions.map(({ state, fileState }) => ({ state, fileState }));
    expect(await doctor(false)).toEqual([
      { state: "unverified", fileState: "not-synced" },
      { state: "unverified", fileState: "collision" },
    ]);
    expect(await doctor(true)).toEqual([
      { state: "not-synced", fileState: undefined },
      { state: "collision", fileState: undefined },
    ]);
    rmSync(root, { recursive: true, force: true });
  });

  it("finds no cloud instructions on a server that predates artifact kinds", async () => {
    const { local, store, workspace, transport } = fixture();
    await local.create({ ...request, assets: [] });
    let probes = 0;
    const preKind = new CloudWorkspaceProvider(workspace, {
      ...transport,
      async call(name, args) {
        if (name === "skills_list" && "kind" in args) {
          probes += 1;
          throw rejection("kind");
        }
        return transport.call(name, args);
      },
    });
    expect(await preKind.list("instructions")).toEqual([]);
    expect(await preKind.list("instructions")).toEqual([]);
    expect(probes).toBe(1);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cloud-instructions-")));
    const runtime = new Runtime(store, () => preKind);
    runtime.configure(root, {
      formatVersion: 1,
      primary: workspace,
      instructions: [
        { adapter: "generic", path: join(root, "AGENTS.md"), artifact: "example" },
      ],
    });
    // The skill named example is not an instructions document.
    await expect(runtime.syncTargets(root)).rejects.toMatchObject({
      code: "INSTRUCTIONS_NOT_FOUND",
    });
    // Other listing failures are not mistaken for a pre-kind server.
    const failing = new CloudWorkspaceProvider(workspace, {
      ...transport,
      async call(name, args) {
        if (name === "skills_list" && "kind" in args)
          throw new RuntimeError("CLOUD_UNAVAILABLE");
        return transport.call(name, args);
      },
    });
    await expect(failing.list("instructions")).rejects.toThrow("CLOUD_UNAVAILABLE");
    rmSync(root, { recursive: true, force: true });
  });
  it("keeps membership errors for servers that predate artifact kinds", async () => {
    const { local, workspace, transport } = fixture();
    const created = await local.create({ ...request, assets: [] });
    let probes = 0;
    const preKind = new CloudWorkspaceProvider(workspace, {
      ...transport,
      async call(name, args) {
        if (name === "skills_list" && "kind" in args) {
          probes += 1;
          throw rejection("kind");
        }
        return transport.call(name, args);
      },
    });
    const base = await local.retrieve(created.skillId);
    const amended = await local.amend({
      skillId: created.skillId,
      baseVersionId: created.versionId,
      proposedBump: "patch",
      idempotencyKey: "amend-pre-kind",
      changes: [
        {
          operation: "replace",
          path: "SKILL.md",
          expectedSha256: createHash("sha256")
            .update(requireValue(base.bundle.files.get("SKILL.md")))
            .digest("hex"),
          content: "Read this document twice.",
        },
      ],
      learning: {
        summary: "Read twice",
        observation: "One read missed details",
        rationale: "A second read catches them",
        confidence: "high",
        evidence: [],
        evidenceUnavailableReason: "Editorial update",
        validation: [],
        validationNotRunReason: "No executable change",
      },
    });
    expect((await preKind.versions(created.skillId)).map((v) => v.id)).toContain(
      created.versionId,
    );
    const [candidate] = (await preKind.candidates(created.skillId)) as {
      review: { id: string; updatedAt: string };
    }[];
    expect(candidate?.review.id).toBe(amended.versionId);
    const decision = (await preKind.decide(
      created.skillId,
      amended.versionId,
      candidate?.review.updatedAt ?? "",
      true,
      "Clearer",
      "approve-pre-kind",
    )) as { result: { candidate: { state: string } } };
    expect(decision.result.candidate.state).toBe("published");
    // A skill is found on the skills page, so no kind probe is sent for it.
    expect(probes).toBe(0);
    await expect(preKind.versions("skill:missing")).rejects.toThrow("SKILL_NOT_FOUND");
    await expect(preKind.candidates("skill:missing")).rejects.toThrow(
      "SKILL_NOT_FOUND",
    );
    await expect(
      preKind.decide(
        "skill:missing",
        "version:missing",
        "",
        true,
        "No",
        "decide-missing",
      ),
    ).rejects.toThrow("SKILL_NOT_FOUND");
    // The server's lack of kinds is learned once.
    expect(probes).toBe(1);
    // Any other rejection still reaches the caller.
    const rejecting = new CloudWorkspaceProvider(workspace, {
      ...transport,
      async call(name, args) {
        if (name === "skills_list" && "kind" in args) throw rejection("limit");
        return transport.call(name, args);
      },
    });
    await expect(rejecting.versions("skill:missing")).rejects.toMatchObject({
      code: "CLOUD_REQUEST_REJECTED",
    });
  });
  it("creates through the shared immutable bundle contract", async () => {
    const { cloud } = fixture();
    const created = await cloud.create(request);
    expect(created.skillId).toBeTruthy();
    expect(
      (await cloud.retrieve(created.skillId, created.versionId)).bundle.skill.name,
    ).toBe(request.name);
  });
  it("uses immutable metadata and verifies every file instead of mutable catalog metadata", async () => {
    const { local, cloud, calls } = fixture();
    const initial = await local.create(request);
    const localSnapshot = await local.retrieve(initial.skillId);
    const cloudSnapshot = await cloud.retrieve(initial.skillId);
    expect(cloudSnapshot.bundle.digest).toBe(localSnapshot.bundle.digest);
    expect(cloudSnapshot.bundle.skill.description).toBe(request.description);
    expect(cloudSnapshot.skill.description).toBe(request.description);
    expect(calls.filter((name) => name === "skill_asset_retrieve")).toHaveLength(2);
    expect(requireValue((await cloud.list())[0]).id).toBe(initial.skillId);
    expect(requireValue((await cloud.versions(initial.skillId))[0]).id).toBe(
      initial.versionId,
    );
  });
  it("rejects a result from another account/workspace and corrupt assets", async () => {
    const { local, workspace, transport } = fixture();
    const initial = await local.create(request);
    const wrong = new CloudWorkspaceProvider(
      { ...workspace, id: "workspace:other" },
      transport,
    );
    await expect(wrong.retrieve(initial.skillId)).rejects.toThrow("WORKSPACE_MISMATCH");
    const corrupt = new CloudWorkspaceProvider(workspace, {
      ...transport,
      async call(name, args) {
        const result = await transport.call(name, args);
        return name === "skill_asset_retrieve"
          ? {
              ...(result as object),
              text: "x".repeat(String((result as { text: string }).text).length),
            }
          : result;
      },
    });
    await expect(corrupt.retrieve(initial.skillId)).rejects.toThrow("DIGEST_MISMATCH");
  });
  it("exports a stable workspace and bundle slug mismatch as an invalid skill, not a change", async () => {
    const { local, workspace, transport } = fixture();
    const created = await local.create(request);
    // The workspace slug differs from the slug in the published skill.json,
    // in every listing or only in the second one.
    const renamed = (renameListing: (listing: number) => boolean) => {
      let listings = 0;
      return new CloudWorkspaceProvider(workspace, {
        ...transport,
        async call(name, args) {
          const result = (await transport.call(name, args)) as {
            skills?: { id: string; slug: string }[];
          };
          if (name !== "skills_list" || !renameListing(listings++)) return result;
          return {
            ...result,
            skills: result.skills?.map((s) =>
              s.id === created.skillId ? { ...s, slug: "renamed" } : s,
            ),
          };
        },
      });
    };
    await expect(workspaceRepository(renamed(() => true))).rejects.toMatchObject({
      code: "EXPORT_INVALID",
      message: `Skill ${created.skillId} cannot be exported because its published bundle declares the slug example, not the workspace slug "renamed"`,
    });
    await expect(
      workspaceRepository(renamed((listing) => listing > 0)),
    ).rejects.toMatchObject({ code: "EXPORT_STATE_CHANGED" });
    expect(
      (await workspaceRepository(renamed(() => false))).has("skills/example/SKILL.md"),
    ).toBe(true);
  });
  it("caches cloud instructions reads without queueing skill usage", async () => {
    const { cloud, local, workspace } = fixture();
    const document = await local.create({
      ...request,
      kind: "instructions",
      assets: [],
    });
    const created = await local.create({
      ...request,
      slug: "skill",
      idempotencyKey: "create-skill",
    });
    const runtime = new Runtime(local.store);
    local.store.set("analytics:consent", true);
    const read = await cloud.retrieve(document.skillId);
    runtime.observeRead(read, "codex");
    expect(runtime.usage.report()).toMatchObject({ counts: {}, pending: 0 });
    const { workspaceKey } = await import("./contracts.js");
    expect(
      local.store.entries(`cache:${workspaceKey(workspace)}:${document.skillId}:`),
    ).toEqual([
      [
        `cache:${workspaceKey(workspace)}:${document.skillId}:${read.version.id}`,
        expect.objectContaining({
          skill: expect.objectContaining({
            id: document.skillId,
            kind: "instructions",
          }),
          digest: read.bundle.digest,
        }),
      ],
    ]);
    await expect(local.store.bundle(read.bundle.digest)).resolves.toMatchObject({
      digest: read.bundle.digest,
    });
    runtime.observeRead(await cloud.retrieve(created.skillId), "codex");
    const membership = new Set((await cloud.list()).map((item) => item.id));
    expect(
      await runtime.usage.upload(
        async (events) =>
          Promise.all(events.map((event) => cloud.reportUsage(event, membership))),
        workspaceKey(workspace),
      ),
    ).toBe(1);
    expect(runtime.usage.report()).toMatchObject({ pending: 0, quarantined: 0 });
  });
  it("sends idempotent usage receipts only for the exact qualified cloud workspace", async () => {
    const { cloud, local, workspace } = fixture();
    const initial = await local.create(request);
    const event = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      type: "skill_invoked_observed" as const,
      workspace: (await import("./contracts.js")).workspaceKey(workspace),
      skillId: initial.skillId,
      versionId: initial.versionId,
      projectionId: null,
      installationId: randomUUID(),
      agent: "codex",
      model: "unknown",
      modelTrust: "caller-declared" as const,
      sessionId: null,
      delivery: "live-cli" as const,
      freshness: "verified" as const,
      confidence: "observed" as const,
      evidence: null,
    };
    expect(await cloud.reportUsage(event)).toBe(event.id);
    await expect(cloud.reportUsage({ ...event, workspace: "other" })).rejects.toThrow(
      "USAGE_SCOPE_INVALID",
    );
    await expect(
      cloud.reportUsage({ ...event, type: "skill_success_verified" }),
    ).rejects.toThrow("USAGE_SCOPE_INVALID");
  });
  it("never follows a foreign authenticated asset download", async () => {
    const { McpTransport } = await import("./cloud-provider.js");
    const transport = new McpTransport(
      "https://mcp.example.com/mcp",
      async () => "secret",
    );
    await expect(
      transport.download("https://evil.example/asset", 100),
    ).rejects.toBeInstanceOf(RuntimeError);
  });
});
