import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { backgroundSync, type macAgent } from "./background.js";
import { LocalStore, LocalWorkspaceProvider, Runtime, targetSchema } from "./index.js";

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
  await expect(run("disable")).rejects.toThrow("BACKGROUND_AGENT_CHANGED");
  expect(readFileSync(path(), "utf8")).toBe("unowned");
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
