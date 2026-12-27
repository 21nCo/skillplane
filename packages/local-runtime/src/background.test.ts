import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type * as ChildProcess from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { hash } from "./files.js";
import { backgroundSync, macAgent } from "./background.js";
import {
  LocalStore,
  LocalWorkspaceProvider,
  Runtime,
  RuntimeError,
  targetSchema,
} from "./index.js";

const spawnSync = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawnSync,
}));

function fixture() {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "skillplane & background-")));
  const store = new LocalStore(join(project, "home"));
  const runtime = new Runtime(store);
  onTestFinished(() => {
    store.close();
    rmSync(project, { recursive: true, force: true });
  });
  const context = runtime.setup(project, "Local", [
    targetSchema.parse({ adapter: "codex" }),
  ]);
  const provider = new LocalWorkspaceProvider(store, context.primary.id);
  const add = (slug: string, instructions = "Read the notes.") =>
    provider.create({
      name: slug,
      slug,
      description: "Notes",
      tags: [],
      instructions,
      assets: [],
      visibility: "private",
      idempotencyKey: slug,
    });
  let loaded = false;
  let path = "";
  const agent: ReturnType<typeof macAgent> = {
    domain: "gui/501",
    directory: join(project, "LaunchAgents"),
    cli: "/app dir/skillplane.mjs",
    control: vi.fn((action, _service, file) => {
      if (action === "bootstrap") {
        loaded = true;
        path = file ?? "";
      }
      if (action === "bootout") loaded = false;
      return loaded;
    }),
  };
  const run = (action: string) => backgroundSync(runtime, project, action, agent);
  return { run, add, context, runtime, agent, project, path: () => path };
}

it("registers one agent, discovers new skills and disables without uninstalling", async () => {
  const { run, add, project, path, agent } = fixture();
  await expect(run("status")).resolves.toMatchObject({
    enabled: false,
    installed: false,
  });
  await run("enable");
  const plist = readFileSync(path(), "utf8");
  expect(plist).toContain("<integer>1800</integer>");
  expect(plist).toContain("<key>RunAtLoad</key><true/>");
  expect(plist).toContain("skillplane &amp; background-");
  expect(plist).toContain("<string>/app dir/skillplane.mjs</string>");
  await run("enable");
  expect(
    vi.mocked(agent.control).mock.calls.filter(([action]) => action === "bootstrap"),
  ).toHaveLength(1);
  await run("scheduled");
  await add("example");
  await expect(run("scheduled")).resolves.toMatchObject({
    result: "ok",
    projections: 1,
  });
  await expect(run("status")).resolves.toMatchObject({
    enabled: true,
    runs: [{ projections: 1 }, { projections: 0 }],
  });
  await run("disable");
  expect(existsSync(path())).toBe(false);
  expect(existsSync(join(project, ".agents/skills/example/SKILL.md"))).toBe(true);
  await expect(run("scheduled")).rejects.toThrow("BACKGROUND_DISABLED");
});

it("never accepts a trust increase, a changed project or a missing source", async () => {
  const { run, add, runtime, project, context } = fixture();
  await add("existing");
  await run("enable");
  await run("scheduled");
  await add("restricted", "Use https://example.com/.");
  await expect(run("scheduled")).rejects.toThrow("TRUST_APPROVAL_REQUIRED");
  expect(existsSync(join(project, ".agents/skills/restricted"))).toBe(false);
  expect(runtime.store.entries("pending-trust:")).toHaveLength(1);
  vi.spyOn(runtime, "catalog").mockResolvedValueOnce([]);
  await expect(run("scheduled")).rejects.toThrow("BACKGROUND_SOURCE_CHANGED");
  expect(existsSync(join(project, ".agents/skills/existing"))).toBe(true);
  runtime.configure(project, { ...context, targets: [] });
  await expect(run("scheduled")).rejects.toThrow("BACKGROUND_CONFIG_CHANGED");
});

it("records only safe codes and bounds the local history", async () => {
  const { run, runtime } = fixture();
  await run("enable");
  vi.spyOn(runtime, "catalog").mockRejectedValue(new Error("test-private-content"));
  for (let i = 0; i < 21; i++)
    await expect(run("scheduled")).rejects.toThrow("SYNC_FAILED");
  const status = await run("status");
  expect(JSON.stringify(status)).not.toContain("test-private-content");
  expect(status).toHaveProperty("runs.length", 20);
});

it("leaves a changed agent intact and rolls back failed registration", async () => {
  const { run, agent, path } = fixture();
  vi.mocked(agent.control)
    .mockReturnValueOnce(false)
    .mockImplementationOnce(() => {
      throw new Error("bootstrap failed");
    });
  await expect(run("enable")).rejects.toThrow("bootstrap failed");
  await expect(run("status")).resolves.toMatchObject({
    enabled: false,
    installed: false,
  });
  await run("enable");
  writeFileSync(path(), "unowned");
  await expect(run("disable")).rejects.toMatchObject({
    code: "BACKGROUND_AGENT_CHANGED",
    message: `The background agent's file was edited by hand. Delete ${path()}, then run skillplane sync disable and skillplane sync enable.`,
  });
  expect(readFileSync(path(), "utf8")).toBe("unowned");
  // The way out that the message names.
  rmSync(path());
  await run("disable");
  await expect(run("enable")).resolves.toMatchObject({ enabled: true });
});

it("gathers all destination approvals before installing and downloads each version once", async () => {
  const { run, add, runtime, project, context } = fixture();
  runtime.configure(project, {
    ...context,
    targets: [{ adapter: "codex" }, { adapter: "claude" }],
  });
  await add("first", "Use https://example.com/");
  await add("second", "Use https://example.org/");
  const calls = vi.spyOn(LocalWorkspaceProvider.prototype, "retrieve");
  onTestFinished(() => calls.mockRestore());
  await run("enable");
  await expect(run("scheduled")).rejects.toThrow("TRUST_APPROVAL_REQUIRED");
  const pending = runtime.store.entries<{ digest: string }>("pending-trust:");
  expect(pending).toHaveLength(4);
  expect(calls).toHaveBeenCalledTimes(2);
  expect(runtime.store.entries("projection:")).toHaveLength(0);
  for (const [key, record] of pending)
    runtime.projections.approve(key.slice("pending-trust:".length), record.digest);
  await expect(run("scheduled")).resolves.toMatchObject({ projections: 4 });
  expect(calls).toHaveBeenCalledTimes(4);
  expect(runtime.store.entries("pending-trust:")).toHaveLength(0);
});

it("finishes or undoes an enable that stopped before the agent was registered", async () => {
  for (const next of ["enable", "disable"]) {
    const { run, agent, runtime, path } = fixture();
    // The process ends inside bootstrap: its open transaction never commits.
    const { transaction } = runtime.store;
    let calls = 0;
    const stopped = vi.spyOn(runtime.store, "transaction");
    stopped.mockImplementation((work) => {
      if (++calls === 2) throw new Error("stopped");
      return transaction.call(runtime.store, work) as never;
    });
    await expect(run("enable")).rejects.toThrow("stopped");
    stopped.mockRestore();
    await expect(run("status")).resolves.toMatchObject({ enabled: false });
    await expect(run(next)).resolves.toMatchObject({ enabled: next === "enable" });
    expect(path() !== "" && existsSync(path())).toBe(next === "enable");
    expect(agent.control).toHaveBeenCalled();
  }
});

it("removes an agent whose registration timed out after it was loaded", async () => {
  const { run, agent } = fixture();
  let loaded = false;
  vi.mocked(agent.control).mockImplementation((action) => {
    if (action === "bootout") loaded = false;
    if (action === "bootstrap") {
      loaded = true;
      throw new Error("timed out");
    }
    return loaded;
  });
  await expect(run("enable")).rejects.toThrow("timed out");
  expect(loaded).toBe(false);
  await expect(run("status")).resolves.toMatchObject({
    enabled: false,
    installed: false,
  });
});

/** A scheduled skill at its first version, with a newer version published after it. */
async function upgraded() {
  const base = fixture();
  const { run, add, runtime, project, context } = base;
  const created = await add("example");
  await run("enable");
  await run("scheduled");
  const provider = new LocalWorkspaceProvider(runtime.store, context.primary.id);
  const { bundle } = await provider.retrieve(created.skillId);
  const amended = await provider.amend({
    skillId: created.skillId,
    baseVersionId: created.versionId,
    idempotencyKey: "newer",
    proposedBump: "patch",
    changes: [
      {
        operation: "replace",
        path: "SKILL.md",
        expectedSha256: hash(bundle.files.get("SKILL.md") ?? ""),
        content: "Read the newer notes.",
      },
    ],
    learning: {
      summary: "Newer notes",
      observation: "The notes changed",
      rationale: "Point at the newer notes",
      confidence: "high",
      evidence: [],
      evidenceUnavailableReason: "Editorial update",
      validation: [],
      validationNotRunReason: "No executable change",
      sourceContextId: null,
      tags: [],
    },
  });
  const [row] = await provider.candidates(created.skillId);
  await provider.decide(
    created.skillId,
    amended.versionId,
    String(row?.expectedUpdatedAt),
    true,
    "Reviewed content",
    "approve-newer",
  );
  const current = () => {
    const id = runtime.projections.projectIds(project)[0] ?? "";
    return runtime.projections.get(id);
  };
  const pin = (id: string) => {
    runtime.configure(project, {
      ...context,
      targets: [
        {
          adapter: "codex",
          policy: { mode: "pinned", version: { kind: "pinned", id } },
        },
      ],
    });
  };
  return { ...base, created, amended, current, pin };
}

it("keeps a rolled back version until a sync someone starts", async () => {
  const { run, runtime, project, created, amended } = await upgraded();
  await run("scheduled");
  const id = runtime.projections.projectIds(project)[0] ?? "";
  expect(runtime.projections.get(id).version.id).toBe(amended.versionId);
  await runtime.projections.rollback(id);
  await run("scheduled");
  expect(runtime.projections.get(id).version.id).toBe(created.versionId);
  await runtime.sync(project);
  expect(runtime.projections.get(id).version.id).toBe(amended.versionId);
});

it("stops when the project changes while a run is downloading", async () => {
  const { run, add, runtime, project, context } = fixture();
  await add("example");
  await run("enable");
  const retrieve = LocalWorkspaceProvider.prototype.retrieve;
  const download = vi
    .spyOn(LocalWorkspaceProvider.prototype, "retrieve")
    .mockImplementation(function (this: LocalWorkspaceProvider, ...args) {
      runtime.configure(project, { ...context, targets: [{ adapter: "claude" }] });
      return retrieve.apply(this, args);
    });
  onTestFinished(() => download.mockRestore());
  await expect(run("scheduled")).rejects.toThrow("BACKGROUND_CONFIG_CHANGED");
  expect(runtime.store.entries("projection:")).toHaveLength(0);
});

it("says why background sync cannot be switched on here", async () => {
  const { run, runtime, project, context } = fixture();
  runtime.configure(project, { ...context, targets: [] });
  await expect(run("enable")).rejects.toMatchObject({
    code: "BACKGROUND_SKILLS_ONLY",
    message:
      "This project has no skill target. Add one to targets in skillplane.json, then run skillplane sync enable again.",
  });
  runtime.configure(project, {
    ...context,
    instructions: [{ adapter: "codex", artifact: "example" }],
  });
  await expect(run("enable")).rejects.toMatchObject({
    code: "BACKGROUND_SKILLS_ONLY",
    message:
      "This project also manages instruction files, which background sync does not touch. Run skillplane sync yourself instead.",
  });
  rmSync(join(project, "skillplane.json"));
  await expect(run("enable")).rejects.toMatchObject({
    code: "REQUEST_FAILED",
    message:
      "This folder is not a Skillplane project. Go to your project folder, or run skillplane init here first.",
  });
  await expect(run("stats")).rejects.toMatchObject({
    code: "ARGUMENT_INVALID",
    message:
      "Use skillplane sync alone, or add one of these words: enable, status, disable.",
  });
});

it("records an unreachable server and a refused sign-in as different results", async () => {
  const { run, runtime } = fixture();
  await run("enable");
  const sync = vi.spyOn(runtime, "syncTargets");
  for (const code of ["OAUTH_UNAVAILABLE", "OAUTH_REFUSED"]) {
    sync.mockRejectedValueOnce(new RuntimeError(code));
    await expect(run("scheduled")).rejects.toThrow(code);
  }
  await expect(run("status")).resolves.toMatchObject({
    runs: [{ result: "OAUTH_REFUSED" }, { result: "OAUTH_UNAVAILABLE" }],
  });
});

it("says what to run when macOS does not start or stop the agent", () => {
  spawnSync.mockReturnValue({ status: 5 });
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  vi.spyOn(process, "getuid").mockReturnValue(501);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const { control } = macAgent();
  expect(() => control("bootstrap", "gui/501")).toThrow(
    "macOS did not start the background sync, so it is not running. Run skillplane sync enable again.",
  );
  expect(() => control("bootout", "gui/501")).toThrow(
    "macOS did not stop the background sync, so it is still on. Run skillplane sync disable again.",
  );
});

it("names the commands that accept changed settings", async () => {
  const { run, runtime, project, context } = fixture();
  await run("enable");
  runtime.configure(project, { ...context, targets: [{ adapter: "claude" }] });
  await expect(run("enable")).rejects.toMatchObject({
    code: "BACKGROUND_RECONFIGURE",
    message:
      "The project settings or the Skillplane installation changed since background sync was switched on. Run skillplane sync disable, then skillplane sync enable.",
  });
});

it("keeps a rollback when the project pins the newer version", async () => {
  const { run, runtime, created, amended, current, pin } = await upgraded();
  pin(amended.versionId);
  await run("disable");
  await run("enable");
  await run("scheduled");
  expect(current().version.id).toBe(amended.versionId);
  await runtime.projections.rollback(current().id);
  await run("scheduled");
  expect(current().version.id).toBe(created.versionId);
});

it("follows the configuration again when its own pin is removed", async () => {
  const { run, runtime, project, context, created, amended, current, pin } =
    await upgraded();
  pin(created.versionId);
  await runtime.sync(project);
  runtime.configure(project, context);
  await run("disable");
  await run("enable");
  await run("scheduled");
  expect(current().version.id).toBe(amended.versionId);
});

it("keeps a rollback made while a run is downloading", async () => {
  const { run, runtime, created, current } = await upgraded();
  await run("scheduled");
  const retrieve = LocalWorkspaceProvider.prototype.retrieve;
  const download = vi
    .spyOn(LocalWorkspaceProvider.prototype, "retrieve")
    .mockImplementationOnce(async function (this: LocalWorkspaceProvider, ...args) {
      await runtime.projections.rollback(current().id);
      return retrieve.apply(this, args);
    });
  onTestFinished(() => download.mockRestore());
  await expect(run("scheduled")).rejects.toThrow("BACKGROUND_SKILLS_CHANGED");
  expect(current().version.id).toBe(created.versionId);
});

it("disables an agent whose record is gone", async () => {
  const { run, runtime, path } = fixture();
  await run("enable");
  for (const [key] of runtime.store.entries("background:")) runtime.store.delete(key);
  rmSync(path());
  await expect(run("enable")).rejects.toThrow("BACKGROUND_AGENT_COLLISION");
  await run("disable");
  await expect(run("enable")).resolves.toMatchObject({ enabled: true });
});

it("leaves instruction clean-up to a sync someone starts", async () => {
  const { run, runtime, project } = fixture();
  await run("enable");
  const queued = vi.spyOn(runtime.projections.instructions, "unconfigurations");
  const release = vi.spyOn(runtime.projections.instructions, "release");
  const recover = vi.spyOn(runtime.projections.instructions, "recover");
  await run("scheduled");
  expect(recover).not.toHaveBeenCalled();
  expect(queued).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
  await runtime.sync(project);
  expect(recover).toHaveBeenCalled();
  expect(queued).toHaveBeenCalled();
  expect(release).toHaveBeenCalled();
});
