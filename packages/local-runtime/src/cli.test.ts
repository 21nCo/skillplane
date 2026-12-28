import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

const packageRoot = resolve(import.meta.dirname, "..");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
const cli = resolve(packageRoot, "dist/skillplane.mjs");
beforeAll(() => {
  execFileSync(process.execPath, ["build.mjs"], { cwd: packageRoot });
});

it("documents fetch without confusing its version option with the CLI version", () => {
  const result = spawnSync(
    process.execPath,
    [cli, "fetch", "--version", "1.0.0", "--help"],
    { encoding: "utf8", timeout: 5_000 },
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("fetch NAME DIR");
  expect(result.stdout).toContain("--manifest-only");
  expect(result.stdout).toContain("--timeout SECONDS");
});

it("fetches a published skill by slug from an offline primary workspace", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-offline-fetch-")));
  roots.push(root);
  const run = (...args: string[]) =>
    execFileSync(
      process.execPath,
      [cli, "--home", join(root, "state"), "--project", root, ...args],
      { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] },
    );
  run("init", "Test Offline");
  const request = join(root, "request.json");
  const dir = join(root, "fetched");
  writeFileSync(
    request,
    JSON.stringify({
      slug: "test-offline",
      name: "Test Offline",
      instructions: "# Test Offline\n\nTest offline fetch.\n",
      idempotencyKey: "test-create",
    }),
  );
  run("create", request);
  expect(run("fetch", "test-offline", dir, "--version", "1.0.0")).toBe(
    readFileSync(join(dir, ".skillplane-fetch.json"), "utf8"),
  );
  expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toContain("Test offline fetch.");
});

it("dispatches amend by filesystem type and keeps FILE output with or without result", async () => {
  const { main } = await import("./cli.js");
  const { CloudWorkspaceProvider, Runtime } = await import("./index.js");
  const { hash } = await import("./files.js");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-cli-amend-")));
  roots.push(root);
  const workspace = {
    provider: "cloud",
    id: "test-workspace",
    profile: "test-key",
    endpoint: "https://mcp.example.test/mcp",
  } as const;
  writeFileSync(
    join(root, "skillplane.json"),
    JSON.stringify({ formatVersion: 1, primary: workspace }),
  );
  const file = join(root, "request");
  const dir = join(root, "folder.json");
  mkdirSync(dir);
  const request = {
    skillId: "skill:test-example",
    baseVersionId: "skill-version:test-base",
    idempotencyKey: "test-amend-file",
    proposedBump: "patch",
    changes: [],
    learning: { summary: "Test amendment" },
  };
  const time = "2026-01-01T00:00:00.000Z";
  let rich = false;
  const calls: unknown[] = [];
  const provider = new CloudWorkspaceProvider(workspace, {
    async call(name, args) {
      expect(name).toBe("skill_amend");
      const input = { ...args };
      delete input.caller;
      calls.push(input);
      return {
        requestId: "test-request",
        skillId: request.skillId,
        baseVersionId: request.baseVersionId,
        candidate: {
          id: "skill-version:test-amend",
          revision: 2,
          state: "candidate",
          semanticVersion: null,
          digest: `sha256:${hash("test-content")}`,
          proposedBump: "patch",
          createdAt: time,
          publishedAt: null,
        },
        review: { id: "test-review", status: "pending" },
        policyDecision: {
          outcome: "review_required",
          reason: "policy_requires_review",
          matchedRule: null,
        },
        autoPublished: false,
        ...(rich
          ? {
              result: {
                outcome: "waiting",
                message: "Waiting for review.",
                versionId: "skill-version:test-amend",
                semanticVersion: null,
                reason: "policy_requires_review",
                rule: null,
                limit: null,
                reviewUrl: null,
              },
            }
          : {}),
      };
    },
    async download() {
      throw new Error("Unexpected asset request");
    },
  });
  const retrieve = vi
    .spyOn(provider, "retrieve")
    .mockImplementation(
      async () => ({}) as Awaited<ReturnType<typeof provider.retrieve>>,
    );
  const connect = vi.spyOn(Runtime.prototype, "provider").mockReturnValue(provider);
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  onTestFinished(() => {
    log.mockRestore();
    connect.mockRestore();
    retrieve.mockRestore();
  });
  const context = ["--home", join(root, "state"), "--project", root, "amend"];
  for (const includeResult of [undefined, true]) {
    rich = includeResult === true;
    writeFileSync(file, JSON.stringify({ ...request, includeResult }));
    await main([...context, file]);
  }
  const legacyOutput =
    '{\n  "skillId": "skill:test-example",\n  "versionId": "skill-version:test-amend"\n}';
  expect(log.mock.calls).toEqual([[legacyOutput], [legacyOutput]]);
  expect(calls).toEqual([
    { ...request, includeResult: true },
    { ...request, includeResult: true },
  ]);
  await expect(main([...context, dir])).rejects.toMatchObject({
    code: "AMEND_NOTE_INVALID",
  });
  expect(calls).toHaveLength(2);
});

it("uses plain folder errors and preserves the packaged FILE error bytes and exit code", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-cli-amend-exit-")));
  roots.push(root);
  const common = [cli, "--home", join(root, "state"), "--project", root];
  const opts = {
    encoding: "utf8",
    timeout: 5_000,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  } as const;
  expect(
    spawnSync(process.execPath, [...common, "init", "Test Offline"], opts).status,
  ).toBe(0);
  const file = join(root, "invalid");
  writeFileSync(file, "{");
  const legacy = spawnSync(process.execPath, [...common, "amend", file], opts);
  expect({
    status: legacy.status,
    stdout: legacy.stdout,
    stderr: legacy.stderr,
  }).toEqual({
    status: 1,
    stdout: "",
    stderr:
      '{"error":"request_failed","message":"Request failed validation or authorization; inspect inputs and run doctor"}\n',
  });
  const dir = join(root, "folder.json");
  mkdirSync(dir);
  const folder = spawnSync(process.execPath, [...common, "amend", dir], opts);
  expect({
    status: folder.status,
    stdout: folder.stdout,
    stderr: folder.stderr,
  }).toEqual({
    status: 1,
    stdout: "",
    stderr: "Fetch the whole skill from this workspace before amending the folder.\n",
  });
});

describe("packaged global CLI", () => {
  it("prints the package version from a standalone executable", () => {
    const root = mkdtempSync(join(tmpdir(), "skillplane-cli-version-"));
    roots.push(root);
    const standalone = join(root, "skillplane.mjs");
    copyFileSync(cli, standalone);
    const manifest = JSON.parse(
      readFileSync(join(packageRoot, "package.json"), "utf8"),
    );
    for (const flag of ["--version", "-v"]) {
      const text = execFileSync(process.execPath, [standalone, flag], {
        encoding: "utf8",
      });
      expect(text.trim()).toBe(manifest.version);
    }
  });

  it("prints the manifest version from source without resolving the working directory", async () => {
    const { main } = await import("./cli.js");
    const manifest = JSON.parse(
      readFileSync(join(packageRoot, "package.json"), "utf8"),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());

    const cwd = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw new Error("The working directory is unavailable");
    });
    try {
      await main(["--version"]);
    } finally {
      cwd.mockRestore();
    }

    expect(log).toHaveBeenCalledExactlyOnceWith(manifest.version);
  });

  it("prints scoped help for the root and every command without creating state", async () => {
    const { main } = await import("./cli.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    const root = mkdtempSync(join(tmpdir(), "skillplane-cli-help-"));
    roots.push(root);
    const state = join(root, "unused-state");
    const commands = [
      "init",
      "configure",
      "profile",
      "profile add",
      "profile list",
      "list",
      "create",
      "amend",
      "candidates",
      "decide",
      "retrieve",
      "export",
      "import",
      "sync",
      "resolve",
      "approve-trust",
      "instructions",
      "instructions adopt",
      "instructions list",
      "rollback",
      "uninstall",
      "doctor",
      "usage",
      "usage-upload",
      "usage-record",
      "usage-consent",
    ];
    const output = async (args: string[]) => {
      log.mockClear();
      await main(args);
      expect(log).toHaveBeenCalledTimes(1);
      return String(log.mock.calls[0]?.[0]);
    };
    for (const flag of ["--help", "-h"]) {
      const run = (command: string[]) => output(["--home", state, ...command, flag]);
      const rootHelp = await run([]);
      expect(await output(["--project", "--home", state, root, flag])).toBe(rootHelp);
      expect(rootHelp).toContain("skillplane --version, skillplane -v");
      for (const command of commands) {
        const text = await run(command.split(" "));
        expect(rootHelp, command).toContain(`  ${command} `);
        expect(text, command).toContain(`  ${command} `);
        expect(text, command).not.toContain("--version");
        if (command !== "doctor")
          expect(text, command).not.toContain("  doctor [--online]");
      }
      expect(await run(["profile", "add"])).not.toContain("  profile list ");
      expect(await run(["help"])).toBe(rootHelp);
      const retrieveHelp = await run(["retrieve"]);
      expect(retrieveHelp).toContain("--agent PRODUCT");
      expect(
        execFileSync(process.execPath, [cli, "--home", state, "retrieve", flag], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trimEnd(),
      ).toBe(retrieveHelp);
      const exportHelp = await run(["export", "--git", "./test-output"]);
      expect(await run(["--git", "./test-output", "export"])).toBe(exportHelp);
      expect(exportHelp).toContain("  export --git DIR [--force]");
      expect(exportHelp).not.toContain("  export SKILL_ID");
    }
    expect(existsSync(state)).toBe(false);
  }, 15_000);

  it("forwards opaque IDs and preserves the provider error when adding ID guidance", async () => {
    const { main } = await import("./cli.js");
    const { LocalWorkspaceProvider, RuntimeError } = await import("./index.js");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-cli-retrieve-")));
    roots.push(root);
    const project = join(root, "project");
    mkdirSync(project);
    const context = ["--home", join(root, "state"), "--project", project];
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    await main([...context, "init", "Offline"]);
    await expect(
      main([...context, "list", "--primary", "extra"]),
    ).rejects.toMatchObject({
      code: "ARGUMENT_INVALID",
    });
    const error = new RuntimeError("CLOUD_UNAVAILABLE", "Cloud connection failed");
    const retrieve = vi
      .spyOn(LocalWorkspaceProvider.prototype, "retrieve")
      .mockRejectedValue(error);
    onTestFinished(() => retrieve.mockRestore());

    await expect(
      main([...context, "retrieve", "--primary", "test-version"]),
    ).rejects.toMatchObject({
      code: error.code,
      message: expect.stringMatching(
        /^Cloud connection failed\nIf you passed a slug, .*skillplane list --primary/,
      ),
    });
    expect(retrieve).toHaveBeenCalledWith("--primary", "test-version");
    await expect(main([...context, "retrieve", "skill:test-id"])).rejects.toBe(error);
  });

  it("installs and completes offline initialization, creation, invocation, export and diagnostics", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-cli-")));
    roots.push(root);
    const project = join(root, "project");
    mkdirSync(project);
    const bin = join(root, "bin");
    execFileSync(process.execPath, [
      resolve(packageRoot, "../../scripts/install-local-client.mjs"),
      bin,
    ]);
    const installed = join(bin, "skillplane");
    const cliArgs = (...args: string[]) => [
      installed,
      ...args,
      "--home",
      join(root, "state"),
      "--project",
      project,
    ];
    const run = (...args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, cliArgs(...args), { encoding: "utf8" }),
      );
    const config = run("init", "Offline", "--target", "codex");
    expect(config.primary.provider).toBe("local");
    const literalProject = join(root, "literal-project");
    mkdirSync(literalProject);
    execFileSync(
      process.execPath,
      [
        installed,
        "--home",
        join(root, "state"),
        "--project",
        literalProject,
        "init",
        "--",
        "-h",
      ],
      { stdio: "pipe" },
    );
    expect(existsSync(join(literalProject, "skillplane.json"))).toBe(true);
    const file = join(root, "create.json");
    writeFileSync(
      file,
      JSON.stringify({
        slug: "read",
        name: "Read",
        instructions: "Read the supplied document.",
        idempotencyKey: "create",
      }),
    );
    const created = run("create", file);
    expect(created.skillId).toMatch(/^skill:/);
    const missingMount = join(root, "missing-mount-project");
    mkdirSync(missingMount);
    writeFileSync(
      join(missingMount, "skillplane.json"),
      JSON.stringify({
        ...config,
        aliases: { [`local:${config.primary.id}/${created.skillId}`]: "alias-read" },
        mounts: [
          {
            workspace: {
              provider: "local",
              id: "00000000-0000-4000-8000-000000000001",
            },
          },
        ],
      }),
    );
    const listPrimary = spawnSync(
      process.execPath,
      [
        installed,
        "list",
        "--primary",
        "--home",
        join(root, "state"),
        "--project",
        missingMount,
      ],
      { encoding: "utf8" },
    );
    expect(listPrimary.status).toBe(0);
    expect(JSON.parse(listPrimary.stdout)).toEqual([
      { name: "read", workspace: expect.any(String), skillId: created.skillId },
    ]);
    const slug = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", ...cliArgs("retrieve", "read")],
      { encoding: "utf8" },
    );
    expect(slug.status).toBe(1);
    expect(JSON.parse(slug.stderr)).toEqual({
      error: "skill_not_found",
      message: expect.stringMatching(
        /skill:.*skillplane list.*skillplane instructions list/,
      ),
    });
    expect(run("retrieve", created.skillId).instructions).toBe(
      "Read the supplied document.",
    );
    expect(run("read", "--help").instructions).toBe("Read the supplied document.");
    const listWithFlagLikeHome = spawnSync(
      process.execPath,
      [installed, "--home", "-h", "--project", project, "list"],
      { cwd: root, encoding: "utf8" },
    );
    expect(listWithFlagLikeHome.status).toBe(1);
    expect(listWithFlagLikeHome.stderr).toContain('"error":"workspace_not_found"');
    const records = run("sync");
    expect(records).toHaveLength(1);
    const record = records[0];
    const resolved = run("resolve", record.id, "--agent", "codex");
    expect(resolved.useEmbedded).toBe(true);
    expect(resolved.instructions).toBeUndefined();
    expect(run("doctor").projections[0].health).toBe("healthy");
    expect(run("usage").uploadEnabled).toBe(false);
    const archive = join(root, "export.zip");
    run("export", created.skillId, archive);
    expect(readFileSync(archive).length).toBeGreaterThan(0);
    const repository = join(root, "repository");
    expect(run("export", "--git", repository)).toMatchObject({ files: 4 });
    expect(readFileSync(join(repository, "skills/read/SKILL.md"), "utf8")).toBe(
      "Read the supplied document.",
    );
    run("uninstall", record.id);
    expect(run("doctor").projections).toHaveLength(0);
    const overwrite = spawnSync(process.execPath, [
      resolve(packageRoot, "../../scripts/install-local-client.mjs"),
      bin,
    ]);
    expect(overwrite.status).not.toBe(0);
    // This packaged-CLI flow launches multiple Node processes under concurrent CI.
  }, 30_000);
  it("keeps a leading BOM in retrieved, read and exported instructions", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-cli-bom-")));
    roots.push(root);
    const run = (...args: string[]) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [cli, "--home", join(root, "state"), "--project", root, ...args],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ),
      );
    run("init", "Local");
    const instructions = "\uFEFFRead the supplied document.";
    const file = join(root, "create.json");
    writeFileSync(
      file,
      JSON.stringify({
        slug: "read",
        name: "Read",
        instructions,
        idempotencyKey: "create",
      }),
    );
    const { skillId } = run("create", file);
    expect(run("retrieve", skillId).instructions).toBe(instructions);
    expect(run("read").instructions).toBe(instructions);
    const repository = join(root, "repository");
    run("export", "--git", repository);
    expect(readFileSync(join(repository, "skills/read/SKILL.md"), "utf8")).toBe(
      instructions,
    );
  }, 30_000);

  it.each(["login", "logout", "sync enable", "sync status", "sync disable"])(
    "prints scoped help for %s without creating state",
    async (command) => {
      const { main } = await import("./cli.js");
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      onTestFinished(() => log.mockRestore());
      const state = join(tmpdir(), "skillplane-cli-help-unused");
      await main(["--home", state, ...command.split(" "), "--help"]);
      expect(String(log.mock.calls[0]?.[0])).toContain(`  ${command} `);
      expect(existsSync(state)).toBe(false);
    },
  );

  it("syncs instruction files across concurrent processes and exits non-zero on a collision", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-cli-instr-")));
    roots.push(root);
    const home = join(root, "home");
    const project = join(root, "project");
    mkdirSync(home);
    mkdirSync(project);
    const env = { ...process.env, HOME: home };
    const args = (...rest: string[]) => [
      cli,
      ...rest,
      "--home",
      join(root, "state"),
      "--project",
      project,
    ];
    const run = (...rest: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, args(...rest), { encoding: "utf8", env }),
      );
    const context = run("init", "Offline");
    const config = join(root, "config.json");
    writeFileSync(
      config,
      JSON.stringify({
        ...context,
        instructions: [
          { adapter: "claude", artifact: "global" },
          { adapter: "codex", artifact: "global" },
        ],
      }),
    );
    run("configure", config);
    // Large enough that a non-atomic write would be observable mid-copy.
    const body = `# Global\n\n${"Use the composio CLI when no connector exists.\n".repeat(10_000)}`;
    const request = join(root, "create.json");
    writeFileSync(
      request,
      JSON.stringify({
        kind: "instructions",
        slug: "global",
        name: "Global",
        instructions: body,
        idempotencyKey: "create",
      }),
    );
    const created = run("create", request);
    expect(run("instructions", "list")).toEqual([
      { name: "global", workspace: expect.any(String), skillId: created.skillId },
    ]);

    const claude = join(home, ".claude", "CLAUDE.md");
    mkdirSync(join(home, ".claude"));
    // A reader polls the target for the whole race and counts reads whose
    // bytes are not exactly the published document. It reports ready only
    // after a completed poll, so the syncs start while it is already polling,
    // and it stops only on the done marker: its safeguard deadline outlasts
    // the test. How many polls overlap a live sync is up to the scheduler, so
    // no count of them is asserted. What holds regardless: no read ever saw
    // torn or foreign bytes, and exact reads prove the digest oracle matches.
    // Atomic replacement of an existing file rests on the same-directory
    // rename, covered in-process by the v1/v2 test.
    const reader = spawn(process.execPath, [
      "-e",
      `const fs=require("node:fs");const {createHash}=require("node:crypto");
         const [file,digest]=process.argv.slice(1);let bad=0,exact=0;
         const read=()=>{try{const b=fs.readFileSync(file);
           if(createHash("sha256").update(b).digest("hex")!==digest)bad++;else exact++;}
           catch(e){if(e.code!=="ENOENT")bad++;}};
         read();process.stdout.write("ready\\n");
         const stop=Date.now()+120000;
         while(!fs.existsSync(file+".done")&&Date.now()<stop)read();
         read();process.stdout.write(JSON.stringify({bad,exact}));`,
      claude,
      createHash("sha256").update(body).digest("hex"),
    ]);
    // Stops a reader the test abandoned before the done marker.
    onTestFinished(() => void reader.kill());
    let readerOutput = "";
    const readerClosed = new Promise((done) => reader.on("close", done));
    await new Promise<void>((ready) =>
      reader.stdout.on("data", (chunk: Buffer) => {
        readerOutput += chunk.toString();
        if (readerOutput.includes("ready\n")) ready();
      }),
    );
    const syncs = await Promise.all(
      [0, 1].map(
        () =>
          new Promise<{ status: number | null; stdout: string; stderr: string }>(
            (done) => {
              const child = spawn(process.execPath, args("sync"), { env });
              let stdout = "";
              let stderr = "";
              child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
              child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
              child.on("close", (status) => done({ status, stdout, stderr }));
            },
          ),
      ),
    );
    writeFileSync(`${claude}.done`, "");
    await readerClosed;
    const observed = JSON.parse(readerOutput.slice(readerOutput.indexOf("\n") + 1)) as {
      bad: number;
      exact: number;
    };
    expect(observed.bad).toBe(0);
    expect(observed.exact).toBeGreaterThan(0);
    // Both runs succeed: one writes the file, the other finds that identical
    // result under the projection lock.
    for (const result of syncs) {
      expect(result.stderr).not.toContain('"error"');
      expect(result.status).toBe(0);
    }
    const [first, second] = syncs.map(
      (result) => JSON.parse(result.stdout) as { path: string; eventId: string }[],
    );
    expect(first?.map((row) => row.eventId)).toEqual(second?.map((row) => row.eventId));
    run("sync");
    expect(readFileSync(claude, "utf8")).toBe(body);
    expect(readFileSync(join(home, ".codex", "AGENTS.md"), "utf8")).toBe(body);
    const doctor = run("doctor");
    expect(doctor.instructions.map((row: { state: string }) => row.state)).toEqual([
      "in-sync",
      "in-sync",
    ]);

    // An unmanaged file in a fresh home is refused, byte for byte, with a failing exit.
    const other = join(root, "other-home");
    mkdirSync(join(other, ".codex"), { recursive: true });
    writeFileSync(join(other, ".codex", "AGENTS.md"), "mine\n");
    const refused = spawnSync(process.execPath, args("sync"), {
      encoding: "utf8",
      env: { ...env, HOME: other },
    });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("projection_collision");
    expect(readFileSync(join(other, ".codex", "AGENTS.md"), "utf8")).toBe("mine\n");
  }, 30_000);
  it("help and validation errors work without service dependencies or secret output", () => {
    expect(
      execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" }),
    ).toContain("Skillplane local and cloud");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-invalid-")));
    const result = spawnSync(
      process.execPath,
      [cli, "resolve", "missing", "--home", root],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("projection_not_found");
  });
});
