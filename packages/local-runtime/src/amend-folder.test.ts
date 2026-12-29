import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { hash } from "./files.js";
import { amendSkillFolder, PENDING_AMEND } from "./amend-folder.js";
import {
  CloudWorkspaceProvider,
  McpTransport,
  type FolderAmendRequest,
} from "./cloud-provider.js";
import { FETCH_NOTE, type FetchFolderNote } from "./fetch-folder.js";
import { declaredCaller } from "./contracts.js";
import { Runtime } from "./runtime.js";

const workspace = {
  provider: "cloud",
  id: "test-workspace",
  profile: "test-key",
  endpoint: "https://mcp.example.test/mcp",
} as const;
const key = "test-api-token";
const time = "2026-01-01T00:00:00.000Z";
const skill = {
  id: "skill:test-folder",
  workspaceId: workspace.id,
  workspaceSlug: workspace.id,
  slug: "test-folder",
  name: "Test Folder",
  description: "Test skill",
  tags: [],
  visibility: "private",
};
type Contents = Record<string, string | Uint8Array>;
const original = {
  "SKILL.md": "# Test Folder\n\nRead this.\n",
  "references/change.txt": "test-original",
  "references/delete.txt": "test-delete",
  "references/remote.txt": "test-remote-original",
};

function makeVersion(revision: number, contents: Contents) {
  const semanticVersion = `1.0.${String(revision - 1)}`;
  const body: Contents = {
    ...contents,
    "skill.json": `{"version":"${semanticVersion}"}`,
    "skill.lock.json": `{"revision":${String(revision)}}`,
  };
  const files = Object.entries(body).map(([path, value]) => ({
    path,
    sha256: hash(value),
    byteSize: Buffer.from(value).length,
    mediaType: "text/plain",
  }));
  const digest = `sha256:${hash(JSON.stringify(files))}`;
  const manifest = {
    formatVersion: 1,
    files,
    fileCount: files.length,
    digest,
    byteSize: 250,
    expandedByteSize: files.reduce((sum, file) => sum + file.byteSize, 0),
  };
  return {
    body,
    files,
    version: {
      id: `skill-version:test-${String(revision)}`,
      revision,
      digest,
      manifest,
      semanticVersion,
      state: "published",
      byteSize: manifest.byteSize,
      createdAt: time,
      publishedAt: time,
    },
  };
}

type Mode =
  | "published"
  | "waiting"
  | "waiting-lost"
  | "waiting-unchecked"
  | "dependency"
  | "lost"
  | "legacy"
  | "legacy-published"
  | "legacy-lost"
  | "other-field"
  | "wrong-field-path"
  | "mixed-fields"
  | "unreadable"
  | "malformed-result"
  | "timeout"
  | "faults"
  | "form-faults"
  | "damaged-faults"
  | "third"
  | "race"
  | "signed-out"
  | "not-found"
  | "wrong-checksum";

function fixture(mode: Mode = "published") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-amend-test-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const first = makeVersion(1, original);
  const versions = new Map([[first.version.id, first]]);
  let current = first;
  const requests: FolderAmendRequest[] = [];
  const calls: string[] = [];
  const saved: string[] = [];
  const outputs: string[] = [];
  const answers = new Map<string, unknown>();
  const decided = new Map<string, string>();
  let accessKey = key;
  let currentReads = 0;
  interface Answer {
    candidate: { id: string; digest: string; revision: number };
    review: { id: string; status: string };
    policyDecision: unknown;
  }
  const candidateOf = ({ candidate, review, policyDecision }: Answer) => ({
    review: {
      id: review.id,
      status: decided.get(review.id) ?? review.status,
      decisionReason: null,
      requestedBy: { actorType: "service_principal", agent: null, model: null },
      policyDecision,
      reviewedAt: null,
      createdAt: time,
      updatedAt: time,
    },
    candidate: {
      id: candidate.id,
      revision: candidate.revision,
      semanticVersion: null,
      state: "pending_review",
      source: "agent_amendment",
      digest: candidate.digest,
      baseVersionId: first.version.id,
      proposedBump: "patch",
      changeSummary: "Test summary",
      createdAt: time,
      publishedAt: null,
    },
  });
  const note: FetchFolderNote = {
    workspace,
    dir,
    skillId: skill.id,
    slug: skill.slug,
    versionId: first.version.id,
    semanticVersion: first.version.semanticVersion,
    digest: first.version.digest,
    files: first.files.map(({ path, sha256 }) => ({ path, sha256 })),
  };
  const file = (path: string) => join(dir, path);
  const pending = file(PENDING_AMEND);
  const write = (path: string, value: string | Uint8Array) => {
    mkdirSync(dirname(file(path)), { recursive: true });
    writeFileSync(file(path), value);
  };
  const writeNote = (value: unknown) => write(FETCH_NOTE, JSON.stringify(value) + "\n");
  writeNote(note);
  for (const [path, contents] of Object.entries(first.body)) write(path, contents);
  const publish = (contents: Contents) => {
    current = makeVersion(current.version.revision + 1, contents);
    versions.set(current.version.id, current);
    return current;
  };

  vi.stubGlobal("fetch", async (_url: URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${accessKey}`);
    if (mode === "signed-out") return new Response(null, { status: 401 });
    if (init?.method === "GET") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init?.body));
    if (method === "notifications/initialized")
      return new Response(null, { status: 202 });
    const response = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize")
      return response({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "test-server", version: "1" },
      });
    const ok = (structuredContent: unknown) =>
      response({ content: [], structuredContent });
    const fail = (structuredContent: unknown) =>
      response({ content: [], structuredContent, isError: true });
    const refuse = (code: string, message: string, details?: Record<string, string>) =>
      fail({
        ok: false,
        error: { code, message, requestId: "test-request", retryable: false, details },
      });
    const args = params.arguments;
    calls.push(params.name);
    if (params.name === "skill_retrieve") {
      if (mode === "not-found") return refuse("SKILL_NOT_FOUND", "Skill missing");
      if (
        args.version.selector === "current" &&
        ++currentReads === 2 &&
        mode === "third"
      )
        publish({ ...original, "references/remote.txt": "test-third" });
      const data =
        args.version.selector === "current"
          ? current
          : versions.get(args.version.versionId);
      if (!data) return refuse("SKILL_VERSION_NOT_FOUND", "Version missing");
      return ok({
        requestId: "test-retrieve",
        skill,
        ...data,
        body: undefined,
        instructions: data.body["SKILL.md"],
        context: null,
      });
    }
    if (params.name === "skill_asset_retrieve") {
      const base = versions.get(args.version.versionId);
      const descriptor = base?.files.find(({ path }) => path === args.path);
      return ok({
        ...descriptor,
        requestId: "test-asset",
        skillId: skill.id,
        versionId: base?.version.id,
        bundleDigest: base?.version.digest,
        delivery: "base64",
        base64: Buffer.from(
          mode === "wrong-checksum" ? "test-tampered" : (base?.body[args.path] ?? ""),
        ).toString("base64"),
      });
    }
    if (params.name === "skill_candidates_list") {
      if (mode === "waiting-unchecked") return refuse("NOT_FOUND", "Unknown tool");
      return ok({
        requestId: "test-candidates",
        skillId: skill.id,
        candidates: [...answers.values()].map((answer) =>
          candidateOf(answer as Answer),
        ),
        nextCursor: null,
      });
    }
    expect(params.name).toBe("skill_amend");
    const request = args as FolderAmendRequest;
    requests.push(request);
    const disk = readFileSync(pending, "utf8");
    saved.push(disk);
    expect(JSON.parse(disk).request).toEqual(request);
    expect(statSync(pending).mode & 0o777).toBe(0o600);
    expect(disk).not.toContain(accessKey);
    const unknown = (rejectedProperty: string, instancePath = "/") => ({
      rejectedProperty,
      keyword: "additionalProperties",
      instancePath,
    });
    if (mode === "form-faults") {
      const faults = [
        {
          field: "changes[0].expectedSha256",
          fault: "leave it out or send null for a new file",
          expected: "leave it out or send null for a new file",
        },
        {
          field: "caller.agentName",
          fault: "caller.agentName is invalid",
          expected: "A value of type string",
        },
      ];
      const payload = {
        ok: false,
        error: {
          code: "MCPFN_INVALID_ARGUMENTS",
          message: faults[0]?.fault,
          details: {
            issues: [unknown("testField")],
            field: faults[0]?.field,
            faults: JSON.stringify(faults),
            faultCount: 2,
          },
        },
      };
      return response({
        isError: true,
        content: [{ type: "text", text: JSON.stringify(payload) }],
      });
    }
    if (
      request.includeResult &&
      [
        "legacy",
        "legacy-published",
        "legacy-lost",
        "other-field",
        "wrong-field-path",
        "mixed-fields",
      ].includes(mode)
    )
      return fail({
        error: {
          code: "MCPFN_INVALID_ARGUMENTS",
          details: {
            issues: [
              unknown(
                mode === "other-field" ? "testField" : "includeResult",
                mode === "wrong-field-path" ? "/learning" : "/",
              ),
              ...(mode === "mixed-fields" ? [unknown("testField")] : []),
            ],
          },
        },
      });
    if (mode === "faults" || mode === "damaged-faults") {
      return refuse("VALIDATION_FAILED", `Test plain refusal ${key}`, {
        faults:
          mode === "faults"
            ? JSON.stringify([
                {
                  field: "changes[0].path",
                  fault: "Use a valid path",
                  expected: "Skill path",
                },
                {
                  field: "caller.agentName",
                  fault: `Bad caller ${key}`,
                  expected: "Name",
                },
              ])
            : "[{damaged",
      });
    }
    if (mode === "dependency")
      return refuse("SKILL_DEPENDENCY_CONFLICT", "Dependency is unavailable");
    if (mode === "timeout") {
      await new Promise((_, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    if (mode === "race") {
      publish({ ...original, "references/remote.txt": "test-raced" });
      return refuse("SKILL_VERSION_CONFLICT", "Base changed");
    }
    if (answers.has(request.idempotencyKey))
      return ok(answers.get(request.idempotencyKey));
    if (current.version.id !== request.baseVersionId)
      return refuse("SKILL_VERSION_CONFLICT", "Base changed");
    const body = new Map(Object.entries(current.body));
    for (const change of request.changes) {
      if (change.operation === "delete") body.delete(change.path);
      else
        body.set(
          change.path,
          change.content ?? Buffer.from(change.contentBase64 ?? "", "base64"),
        );
    }
    const waiting = mode.startsWith("waiting") || mode === "legacy";
    const contents = Object.fromEntries(body);
    const resultVersion = waiting ? makeVersion(2, contents) : publish(contents);
    const { version } = resultVersion;
    const reason = waiting ? "daily_limit_reached" : "trusted_rule_matched";
    const result = {
      outcome: waiting ? "waiting" : "published",
      reason,
      versionId: version.id,
      semanticVersion: waiting ? null : version.semanticVersion,
      message: waiting
        ? "5 of 5 today for this skill, starts again 00:00 UTC"
        : `Published as ${version.semanticVersion}.`,
      reviewUrl: waiting
        ? "https://app.example.test/test-workspace/skills/test-folder/candidates/test-review"
        : null,
      rule: { source: "skill", index: 0, extra: "test-tolerated" },
      limit: { scope: "skill", used: 5, allowed: 5, resetsAt: time },
      extra: "test-tolerated",
    };
    const answer = {
      requestId: "test-amend",
      skillId: skill.id,
      baseVersionId: request.baseVersionId,
      candidate: {
        id: version.id,
        revision: version.revision,
        state: waiting ? "candidate" : "published",
        semanticVersion: result.semanticVersion,
        digest: version.digest,
        proposedBump: request.proposedBump,
        createdAt: time,
        publishedAt: waiting ? null : time,
      },
      review: {
        id: `test-review-${String(answers.size + 1)}`,
        status: waiting ? "pending" : "approved",
      },
      policyDecision: {
        outcome: waiting ? "review_required" : "auto_publish",
        reason,
        matchedRule: waiting ? null : 0,
      },
      autoPublished: !waiting,
      ...(request.includeResult
        ? {
            result: mode === "malformed-result" ? { outcome: "published" } : result,
            extra: "test-tolerated",
          }
        : {}),
    };
    answers.set(request.idempotencyKey, answer);
    if (["lost", "waiting-lost", "legacy-lost"].includes(mode))
      throw new Error(`Lost answer with ${accessKey}`);
    if (mode === "unreadable")
      return response({ content: [{ type: "text", text: "unreadable response" }] });
    return ok(answer);
  });
  const provider = (oauth = false) =>
    new CloudWorkspaceProvider(
      workspace,
      new McpTransport(workspace.endpoint, () => Promise.resolve(accessKey)),
      declaredCaller("test-agent"),
      oauth,
    );
  const options: Parameters<typeof amendSkillFolder>[0] = {
    workspace,
    dir,
    connect: provider,
    summary: "Test summary",
    why: "Test reason",
    report: (message) => outputs.push(message),
  };
  return {
    dir,
    file,
    note,
    write,
    writeNote,
    pending,
    options,
    outputs,
    requests,
    calls,
    saved,
    answers,
    decided,
    provider,
    useKey: (next: string) => {
      accessKey = next;
    },
    publish,
    readNote: () => JSON.parse(readFileSync(file(FETCH_NOTE), "utf8")),
    run: (overrides?: Partial<typeof options>) =>
      amendSkillFolder({ ...options, ...overrides }),
  };
}
afterEach(() => vi.unstubAllGlobals());

it("prints the form refusal's full fault list and clears the rejected request", async () => {
  const f = fixture("form-faults");
  f.write("references/change.txt", "test-edit");
  await expect(f.run()).rejects.toMatchObject({
    code: "MCPFN_INVALID_ARGUMENTS",
    message: [
      "- changes[0].expectedSha256: leave it out or send null for a new file (expected leave it out or send null for a new file)",
      "- caller.agentName: caller.agentName is invalid (expected A value of type string)",
    ].join("\n"),
  });
  expect(f.requests).toHaveLength(1);
  expect(existsSync(f.pending)).toBe(false);
});

it("sends just one add, replace and delete with exact bytes and base checksums", async () => {
  const f = fixture();
  f.write("assets/test-add.bin", Uint8Array.of(0, 255));
  f.write("references/change.txt", "test-edit");
  rmSync(f.file("references/delete.txt"));
  f.write("skill.json", "test-local-manifest");
  f.write("skill.lock.json", "test-local-lock");
  await f.run({
    model: "test-model",
    step: "minor",
    evidence: "test-log",
    checked: "test-check",
  });
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]).toMatchObject({
    baseVersionId: f.note.versionId,
    proposedBump: "minor",
    includeResult: true,
    caller: { agentName: "test-agent", modelName: "test-model" },
    learning: {
      summary: "Test summary",
      rationale: "Test reason",
      evidence: [{ reference: "test-log" }],
      validation: [{ description: "test-check" }],
    },
    changes: [
      {
        operation: "add",
        path: "assets/test-add.bin",
        expectedSha256: null,
        contentBase64: "AP8=",
      },
      {
        operation: "replace",
        path: "references/change.txt",
        expectedSha256: hash("test-original"),
        content: "test-edit",
      },
      {
        operation: "delete",
        path: "references/delete.txt",
        expectedSha256: hash("test-delete"),
      },
    ],
  });
  expect(f.requests[0]?.changes).toHaveLength(3);
  expect(readFileSync(f.file("skill.json"), "utf8")).toBe("test-local-manifest");
  expect(readFileSync(f.file("skill.lock.json"), "utf8")).toBe("test-local-lock");
  expect(existsSync(f.pending)).toBe(false);
});

it("reports no changes and collects required inputs before making any request", async () => {
  const f = fixture();
  await expect(f.run({ summary: undefined, why: " " })).rejects.toMatchObject({
    message: "Supply valid values for --summary, --why.",
  });
  await f.run();
  expect(f.outputs).toEqual(["No changes in the folder."]);
  expect(f.calls).toEqual([]);
});

it("keeps its note while waiting and the same command makes only one candidate", async () => {
  const f = fixture("waiting");
  f.write("references/change.txt", "test-edit");
  await f.run();
  await f.run();
  expect(f.readNote()).toEqual(f.note);
  expect(f.requests[0]).toEqual(f.requests[1]);
  expect(f.answers.size).toBe(1);
  expect(f.requests[0]?.learning).toMatchObject({
    evidence: [],
    validation: [],
    evidenceUnavailableReason: "not given by the sender",
    validationNotRunReason: "not given by the sender",
  });
  expect(f.outputs.join("\n")).toContain("Waiting for review: daily_limit_reached");
  expect(f.outputs.join("\n")).toContain("Rule: skill (index 0)");
  expect(f.outputs.join("\n")).toContain("5 of 5 for this skill");
  expect(f.outputs.join("\n")).toContain(
    "https://app.example.test/test-workspace/skills/test-folder/candidates/test-review",
  );
  expect(existsSync(f.pending)).toBe(false);
});

it("sends a withdrawn or rejected change as a new one, and the repeat finds that one", async () => {
  const f = fixture("waiting");
  f.write("references/change.txt", "test-edit");
  await f.run();
  f.decided.set("test-review-1", "rejected");
  await f.run();
  expect(f.answers.size).toBe(2);
  expect(f.requests.at(-1)).toMatchObject({ changes: f.requests[0]?.changes });
  await f.run();
  expect(f.answers.size).toBe(2);
  f.decided.set("test-review-2", "rejected");
  await f.run();
  expect(f.answers.size).toBe(3);
  expect(existsSync(f.pending)).toBe(false);
  expect(
    f.outputs.filter((line) => line.startsWith("Waiting for review")),
  ).toHaveLength(4);
});

it("says that a change was decided when its lost answer comes late, and sends nothing new", async () => {
  const f = fixture("waiting-lost");
  f.write("references/change.txt", "test-edit");
  await expect(f.run()).rejects.toMatchObject({ exitCode: 5 });
  f.decided.set("test-review-1", "rejected");
  await f.run();
  expect(f.answers.size).toBe(1);
  expect(f.outputs).toEqual([
    "This change no longer waits for review: rejected.",
    "The folder has no further changes.",
  ]);
  expect(existsSync(f.pending)).toBe(false);
});

it("reports the answer and says so when it cannot check the change", async () => {
  const f = fixture("waiting-unchecked");
  f.write("references/change.txt", "test-edit");
  await f.run();
  expect(f.outputs).toContain("Waiting for review: daily_limit_reached");
  expect(f.outputs.at(-1)).toBe("Could not check whether this change still waits.");
  expect(existsSync(f.pending)).toBe(false);
});

it("does not send a saved request with another access key", async () => {
  const f = fixture("lost");
  f.write("references/change.txt", "test-edit");
  await expect(f.run()).rejects.toMatchObject({ exitCode: 5 });
  f.useKey("test-other-api-token");
  const refusal = await f.run().catch((error: unknown) => error as Error);
  expect(refusal).toMatchObject({
    code: "AMEND_PENDING_SENDER",
    message: expect.stringMatching(/run amend again to send the change\.$/u),
  });
  const { sender } = JSON.parse(f.saved[0] ?? "") as { sender: string };
  for (const secret of [key, "test-other-api-token", sender])
    expect(JSON.stringify([refusal, String(refusal), f.outputs])).not.toContain(secret);
  expect(f.requests).toHaveLength(1);
  expect(readFileSync(f.pending, "utf8")).toBe(f.saved[0]);
  f.useKey(key);
  await f.run();
  expect(f.requests[1]).toEqual(f.requests[0]);
});

it("clears a request refused for its dependencies, so that the corrected files are sent", async () => {
  const f = fixture("dependency");
  f.write("references/change.txt", "test-edit");
  await expect(f.run()).rejects.toMatchObject({ code: "SKILL_DEPENDENCY_CONFLICT" });
  expect(existsSync(f.pending)).toBe(false);
});

it("leaves the files out that Finder writes, but not one that belongs to the skill", async () => {
  const f = fixture();
  f.write(".DS_Store", "test-finder");
  f.write("references/.DS_Store", "test-finder");
  await f.run();
  expect(f.outputs).toEqual(["No changes in the folder."]);
  const own = { path: "references/.DS_Store", sha256: hash("test-own") };
  f.writeNote({ ...f.note, files: [...f.note.files, own] });
  await expect(f.run()).rejects.toMatchObject({ code: "DIGEST_MISMATCH" });
});

it("replays the recorded request before checking versions and only reports later local edits", async () => {
  const f = fixture("lost");
  f.write("references/change.txt", "test-edit");
  await expect(f.run()).rejects.toMatchObject({ exitCode: 5 });
  expect(f.readNote()).toEqual(f.note);
  expect(f.requests).toHaveLength(1);
  expect(readFileSync(f.pending, "utf8")).toBe(f.saved[0]);
  f.write("references/change.txt", "test-further");
  const mark = f.calls.length;
  await f.run({ model: "test-different-model", summary: undefined, why: undefined });
  expect(f.calls.slice(mark)).toEqual(["skill_amend", "skill_retrieve"]);
  expect(f.requests[0]).toEqual(f.requests[1]);
  expect(f.saved[0]).toBe(f.saved[1]);
  expect(f.answers.size).toBe(1);
  expect(f.outputs).toEqual([
    "Published as 1.0.1.",
    "Published version ID: skill-version:test-2",
    'The folder has further changes: "references/change.txt".',
  ]);
  expect(f.readNote().versionId).toBe("skill-version:test-2");
  expect(existsSync(f.pending)).toBe(false);
});

it("reports no further changes after replay and subsequent repeats send nothing", async () => {
  const f = fixture("lost");
  f.write("references/change.txt", "test-edit");
  await expect(f.run()).rejects.toMatchObject({ exitCode: 5 });
  await f.run();
  await f.run();
  expect(f.requests).toHaveLength(2);
  expect(f.answers.size).toBe(1);
  expect(f.outputs.slice(-2)).toEqual([
    "The folder has no further changes.",
    "No changes in the folder.",
  ]);
});

it.each([false, true])(
  "stops by default on a newer base, reporting overlap=%s",
  async (overlap) => {
    const f = fixture();
    f.write("references/change.txt", "test-local");
    const updated = overlap ? "references/change.txt" : "references/remote.txt";
    f.publish({ ...original, [updated]: "test-server-edit" });
    await expect(f.run()).rejects.toMatchObject({
      message: `The latest version is 1.0.1 (skill-version:test-2).\nChanged in that version: "${updated}".\nOverlap: ${overlap ? `"${updated}"` : "none"}.`,
    });
    expect(f.requests).toEqual([]);
  },
);

it("moves disjoint edits to the current base and tells the sender to fetch again", async () => {
  const f = fixture();
  f.write("references/change.txt", "test-local");
  const latest = f.publish({
    ...original,
    "references/remote.txt": "test-server-edit",
  });
  await f.run({ ontoLatest: true });
  const remoteBase = latest.files.find(({ path }) => path === "references/change.txt");
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]).toMatchObject({
    baseVersionId: latest.version.id,
    changes: [
      {
        operation: "replace",
        path: "references/change.txt",
        expectedSha256: remoteBase?.sha256,
      },
    ],
  });
  expect(f.outputs.join("\n")).toContain("Moving the amendment onto 1.0.1");
  expect(f.outputs.at(-1)).toContain("Fetch the skill again");
  expect(f.readNote()).toEqual(f.note);
  expect(readFileSync(f.file("references/remote.txt"), "utf8")).toBe(
    original["references/remote.txt"],
  );
});

it.each(["replace", "add", "delete-local", "delete-remote"])(
  "stops a move on %s overlap",
  async (operation) => {
    const f = fixture();
    const path = operation === "add" ? "references/new.txt" : "references/change.txt";
    const latest = new Map(Object.entries({ ...original, [path]: "test-server-edit" }));
    if (operation === "delete-local") rmSync(f.file(path));
    else f.write(path, "test-local-edit");
    if (operation === "delete-remote") latest.delete(path);
    f.publish(Object.fromEntries(latest));
    await expect(f.run({ ontoLatest: true })).rejects.toMatchObject({
      message: expect.stringContaining(`Overlap: "${path}".`),
    });
    expect(f.requests).toEqual([]);
  },
);

it.each(["third", "race"] as const)(
  "stops if a third version appears during a move (%s)",
  async (mode) => {
    const f = fixture(mode);
    f.write("references/change.txt", "test-local");
    f.publish({ ...original, "references/remote.txt": "test-server-edit" });
    await expect(f.run({ ontoLatest: true })).rejects.toMatchObject({
      code: mode === "third" ? "AMEND_BASE_CHANGED" : "SKILL_VERSION_CONFLICT",
    });
    expect(f.requests).toHaveLength(mode === "third" ? 0 : 1);
    expect(f.readNote()).toEqual(f.note);
    expect(existsSync(f.pending)).toBe(false);
  },
);

it("requires an access key for the read-only browser profile", async () => {
  const f = fixture();
  f.write("references/change.txt", "test-edit");
  await expect(f.run({ connect: () => f.provider(true) })).rejects.toMatchObject({
    message: expect.stringMatching(
      /access key with skills:amend.*skillplane profile add/u,
    ),
  });
  expect(f.calls).toEqual([]);
});

it("runs the folder workflow through the amend command with its options", async () => {
  const f = fixture("waiting");
  const { main } = await import("./cli.js");
  const project = realpathSync(
    mkdtempSync(join(tmpdir(), "skillplane-amend-project-")),
  );
  onTestFinished(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(
    join(project, "skillplane.json"),
    JSON.stringify({ formatVersion: 1, primary: workspace }),
  );
  const provider = f.provider();
  const connect = vi.spyOn(Runtime.prototype, "provider").mockReturnValue(provider);
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  onTestFinished(() => {
    connect.mockRestore();
    log.mockRestore();
  });
  f.write("references/change.txt", "test-edit");
  const args = [
    "--home",
    join(project, "state"),
    "--project",
    project,
    "amend",
    f.dir,
    "--summary",
    "Test CLI summary",
    "--why",
    "Test CLI why",
    "--agent",
    "test-agent",
    "--model",
    "test-model",
    "--step",
    "major",
    "--evidence",
    "Test CLI evidence",
    "--checked",
    "Test CLI check",
  ];
  for (const flag of ["--dry-run", "--onto-latest"]) {
    await expect(main([...args, "--", flag])).rejects.toMatchObject({
      code: "ARGUMENT_INVALID",
    });
    expect(f.calls).toEqual([]);
  }
  await main([...args, "--dry-run"]);
  expect(f.requests).toEqual([]);
  await main(args);
  expect(connect).toHaveBeenCalledWith(workspace, "test-agent");
  expect(f.requests[0]).toMatchObject({
    proposedBump: "major",
    caller: { agentName: "test-agent", modelName: "test-model" },
    learning: {
      summary: "Test CLI summary",
      rationale: "Test CLI why",
      evidence: [{ reference: "Test CLI evidence" }],
      validation: [{ description: "Test CLI check" }],
    },
  });
  expect(log.mock.calls.flat()).toContain("Waiting for review: daily_limit_reached");
});

it.each(["published", "signed-out"] as const)(
  "refuses extra amend FILE arguments before any HTTP request (%s)",
  async (mode) => {
    const f = fixture(mode);
    const { main } = await import("./cli.js");
    f.write(
      "skillplane.json",
      JSON.stringify({ formatVersion: 1, primary: workspace }),
    );
    f.write(
      "request.json",
      JSON.stringify({
        skillId: f.note.skillId,
        baseVersionId: f.note.versionId,
        idempotencyKey: "test-amend-file",
        proposedBump: "patch",
        changes: [],
        learning: { summary: "Test file amendment" },
      }),
    );
    const connect = vi
      .spyOn(Runtime.prototype, "provider")
      .mockReturnValue(f.provider());
    const fetch = vi.fn(globalThis.fetch);
    vi.stubGlobal("fetch", fetch);
    onTestFinished(() => connect.mockRestore());
    const args = [
      "--home",
      f.file("state"),
      "--project",
      f.dir,
      "--agent",
      "test-agent",
      "amend",
      f.file("request.json"),
    ];
    for (const extra of [
      ["--dry-run"],
      ["--why", "test"],
      ["extra"],
      ["--", "--dry-run"],
    ]) {
      await expect(main([...args, ...extra])).rejects.toMatchObject({
        code: "ARGUMENT_INVALID",
        message: expect.stringContaining("amend FILE accepts one file"),
      });
    }
    expect(connect).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("does not send during dry run, including with a saved request", async () => {
  const f = fixture("lost");
  f.write("references/change.txt", "test-edit");
  await f.run({ dryRun: true });
  expect(f.outputs[0]).toMatch(/Dry run.*\n- replace "references\/change.txt"/u);
  expect(f.requests).toEqual([]);
  expect(existsSync(f.pending)).toBe(false);
  await expect(f.run()).rejects.toMatchObject({ exitCode: 5 });
  const saved = readFileSync(f.pending, "utf8");
  const calls = [...f.calls];
  await f.run({ dryRun: true });
  expect(f.calls).toEqual(calls);
  expect(readFileSync(f.pending, "utf8")).toBe(saved);
  expect(f.readNote()).toEqual(f.note);
});

it("refuses an oversized amendment before saving or submitting and accepts a smaller retry", async () => {
  const f = fixture();
  const bytes = Buffer.alloc(1024 * 1024, 255);
  for (const name of ["one", "two", "three"]) f.write(`assets/${name}.bin`, bytes);
  await expect(f.run()).rejects.toMatchObject({
    code: "AMEND_REQUEST_TOO_LARGE",
    message: expect.stringMatching(
      /request is \d+ bytes and the server limit is 4194304 bytes/u,
    ),
  });
  expect(f.requests).toEqual([]);
  expect(existsSync(f.pending)).toBe(false);
  f.write("assets/three.bin", bytes.subarray(0, 1024));
  await f.run();
  expect(f.requests[0]?.changes).toHaveLength(3);
  expect(existsSync(f.pending)).toBe(false);
});

it("advances the note from the exact published manifest for two consecutive edits", async () => {
  const f = fixture();
  f.write("references/change.txt", "test-first-edit");
  await f.run();
  const next = f.readNote() as FetchFolderNote;
  expect(next).toMatchObject({
    versionId: "skill-version:test-2",
    semanticVersion: "1.0.1",
    digest: expect.not.stringMatching(f.note.digest),
    files: expect.arrayContaining([
      { path: "references/change.txt", sha256: hash("test-first-edit") },
      { path: "skill.json", sha256: hash('{"version":"1.0.1"}') },
      { path: "skill.lock.json", sha256: hash('{"revision":2}') },
    ]),
  });
  f.write("references/change.txt", "test-second-edit");
  await f.run();
  expect(f.requests).toHaveLength(2);
  expect(f.requests[1]).toMatchObject({
    baseVersionId: "skill-version:test-2",
    changes: [{ operation: "replace", expectedSha256: hash("test-first-edit") }],
  });
  expect(f.readNote().versionId).toBe("skill-version:test-3");
});

it.each(["legacy", "legacy-published"] as const)(
  "retries only includeResult with the same key (%s)",
  async (mode) => {
    const f = fixture(mode);
    f.write("references/change.txt", "test-edit");
    await f.run();
    expect(f.requests).toHaveLength(2);
    const fallback = { ...f.requests[0] };
    delete fallback.includeResult;
    expect(f.requests[1]).toEqual(fallback);
    expect(f.answers.size).toBe(1);
    expect(f.outputs[0]).toBe(
      "This Skillplane server did not return an amendment result.",
    );
    if (mode === "legacy") {
      expect(f.outputs).toHaveLength(1);
      expect(f.readNote()).toEqual(f.note);
    } else {
      expect(f.readNote().versionId).toBe("skill-version:test-2");
    }
  },
);

it("replays the saved fallback without includeResult when that answer is lost", async () => {
  const f = fixture("legacy-lost");
  f.write("references/change.txt", "test-edit");
  await expect(f.run()).rejects.toMatchObject({ exitCode: 5 });
  await f.run();
  expect(f.requests).toHaveLength(3);
  expect(f.saved[1]).toBe(f.saved[2]);
  expect(f.saved[2]).not.toContain("includeResult");
  expect(f.answers.size).toBe(1);
});

it.each([
  "other-field",
  "wrong-field-path",
  "mixed-fields",
  "unreadable",
  "malformed-result",
  "timeout",
] as const)("does not retry a rejection or missing answer for %s", async (mode) => {
  const f = fixture(mode);
  f.write("references/change.txt", "test-edit");
  const controller = new AbortController();
  if (mode === "timeout") {
    const timer = setTimeout(
      () => controller.abort(new DOMException("Timed out", "TimeoutError")),
      150,
    );
    onTestFinished(() => clearTimeout(timer));
  }
  await expect(f.run({ signal: controller.signal })).rejects.toMatchObject({
    exitCode: mode === "timeout" ? 7 : 1,
  });
  expect(f.requests).toHaveLength(1);
  expect(f.readNote()).toEqual(f.note);
  expect(existsSync(f.pending)).toBe(
    ["unreadable", "malformed-result", "timeout"].includes(mode),
  );
});

it.each(["missing", "damaged", "partial", "foreign", "unsafe-path"])(
  "refuses a %s note with one sentence",
  async (mode) => {
    const f = fixture();
    if (mode === "missing") rmSync(f.file(FETCH_NOTE));
    if (mode === "damaged") f.write(FETCH_NOTE, "{");
    if (mode === "partial") f.writeNote({ ...f.note, partial: true });
    if (mode === "foreign")
      f.writeNote({ ...f.note, workspace: { ...workspace, id: "test-foreign" } });
    if (mode === "unsafe-path")
      f.writeNote({
        ...f.note,
        files: [{ path: "../test-file", sha256: hash("test") }],
      });
    await expect(f.run()).rejects.toMatchObject({
      message: "Fetch the whole skill from this workspace before amending the folder.",
    });
    expect(f.calls).toEqual([]);
  },
);

it.each(["symlink", "symlink-dir", "unsafe-path", "unsafe-pending"])(
  "refuses %s in the folder",
  async (mode) => {
    const f = fixture();
    if (mode === "symlink")
      symlinkSync(f.file("SKILL.md"), f.file("references/test-link"));
    if (mode === "symlink-dir")
      symlinkSync(f.file("references"), f.file("scripts"), "dir");
    if (mode === "unsafe-path") f.write("test-unsupported-top-level", "test");
    if (mode === "unsafe-pending") symlinkSync(f.file("SKILL.md"), f.pending);
    await expect(f.run()).rejects.toMatchObject({
      code: mode === "unsafe-pending" ? "AMEND_PENDING_INVALID" : "AMEND_PATH_INVALID",
    });
    expect(f.calls).toEqual([]);
  },
);

it.each(["faults", "damaged-faults"] as const)(
  "prints %s safely and clears a definite refusal",
  async (mode) => {
    const f = fixture(mode);
    f.write("references/change.txt", "test-edit");
    await expect(f.run()).rejects.toMatchObject({
      message:
        mode === "faults"
          ? "- changes[0].path: Use a valid path (expected Skill path)\n- caller.agentName: Bad caller [redacted] (expected Name)"
          : "Test plain refusal [redacted]",
    });
    expect(f.saved[0]).not.toContain(key);
    expect(f.outputs.join("\n")).not.toContain(key);
    expect(existsSync(f.pending)).toBe(false);
    expect(f.readNote()).toEqual(f.note);
  },
);

it.each([
  ["signed-out", 3],
  ["not-found", 4],
  ["wrong-checksum", 6],
] as const)("preserves the folder exit code for %s", async (mode, exitCode) => {
  const f = fixture(mode);
  f.write("references/change.txt", "test-edit");
  await expect(f.run()).rejects.toMatchObject({ exitCode });
  expect(f.requests).toEqual([]);
  expect(existsSync(f.pending)).toBe(false);
});
