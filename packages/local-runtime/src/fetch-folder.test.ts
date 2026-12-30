import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, expect, it, onTestFinished } from "vitest";
import { createSkillBundle } from "@skillplane/shared-domain/skill-input";
import { FETCH_NOTE } from "./fetch-folder.js";
import { LocalStore } from "./store.js";

const packageRoot = resolve(import.meta.dirname, "..");
const cli = join(packageRoot, "dist/skillplane.mjs");
const secret = "test-api-token";
const endpoint = "https://mcp.example.test/mcp";
const skillId = "skill:test-fetch";
const versionId = "skill-version:test-fetch";
const workspace = {
  provider: "cloud",
  id: "test-workspace",
  profile: "test-key",
  endpoint,
};
const timestamp = "2026-01-01T00:00:00.000Z";
const skill = {
  id: skillId,
  workspaceId: workspace.id,
  workspaceSlug: "test-workspace",
  slug: "test-skill",
  name: "Test Skill",
  description: "Test skill for fetching",
  tags: [],
  visibility: "private",
};
const instructions = "# Test Skill\n\nTest fetch content.\n";
const assets = Array.from({ length: 10 }, (_, index) => ({
  path: `assets/test-${index}.txt`,
  content: `test-content-${index}\n`,
}));
const bundle = await createSkillBundle({ ...skill, instructions, assets });

beforeAll(() => {
  execFileSync(process.execPath, ["build.mjs"], { cwd: packageRoot, timeout: 20_000 });
}, 25_000);

function fixture(
  mode: string,
  renamePath: (path: string) => string = (path) => path,
  auth: "key" | "oauth" = "key",
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "skillplane-fetch-test-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const ref =
    auth === "oauth"
      ? {
          ...workspace,
          endpoint: "https://mcp.skillplane.dev/mcp",
          profile: "test-login",
        }
      : workspace;
  const store = new LocalStore(join(root, "state"));
  const accountId = "test-account";
  store.set(`profile:${ref.profile}`, {
    alias: ref.profile,
    endpoint: ref.endpoint,
    accountId,
    credentialRef: "test-credential",
    ...(auth === "oauth" ? { auth } : {}),
  });
  store.close();
  const project = join(root, "project");
  mkdirSync(project);
  writeFileSync(
    join(project, "skillplane.json"),
    JSON.stringify({
      formatVersion: 1,
      primary: ref,
      mounts: [
        {
          namespace: "test-mount",
          workspace: { ...ref, id: "test-mounted-workspace" },
        },
      ],
    }),
  );
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const command of ["security", "secret-tool"])
    writeFileSync(
      join(bin, command),
      '#!/bin/sh\nprintf "%s\\n" "$SKILLPLANE_TEST_CREDENTIAL"\n',
      { mode: 0o700 },
    );
  const credential =
    auth === "key"
      ? secret
      : Buffer.from(
          JSON.stringify({
            clientId: accountId,
            expiresAt: Date.now() + 3_600_000,
            tokens: {
              access_token: secret,
              refresh_token: "test-refresh-token",
              expires_in: 3_600,
              token_type: "Bearer",
              scope: "skills:read",
            },
          }),
        ).toString("base64url");
  const files = bundle.manifest.files.map((file) => ({
    ...file,
    path: renamePath(file.path),
  }));
  const version = {
    id: versionId,
    semanticVersion: "1.0.0",
    state: "published",
    revision: 1,
    digest: bundle.digest,
    byteSize: bundle.bytes.length,
    manifest: { ...bundle.manifest, files },
    createdAt: timestamp,
    publishedAt: timestamp,
  };
  const fake = join(root, "fake.mjs");
  const trace = join(root, "trace.json");
  const release = join(root, "test-release");
  const payload = {
    secret,
    mode,
    auth,
    trace,
    release,
    skill,
    version,
    endpoint: ref.endpoint,
    instructions,
    files,
    bodies: Object.fromEntries(
      [...bundle.files].map(([path, bytes]) => [
        path,
        Buffer.from(bytes).toString("base64"),
      ]),
    ),
  };
  writeFileSync(
    fake,
    `
    import { existsSync, writeFileSync } from "node:fs";
    const data = ${JSON.stringify(payload)};
    const { origin, pathname } = new URL(data.endpoint);
    const log = { active: 0, peak: 0, downloads: [], selectors: [] };
    const trace = () => writeFileSync(data.trace, JSON.stringify(log));
    globalThis.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.origin !== origin || new Headers(init.headers).get("Authorization") !== "Bearer " + data.secret)
        throw new Error("Unexpected fake request");
      if (data.mode === "signed-out") return new Response(data.secret, { status: 401 });
      if (data.mode === "network") throw new Error("Connection failed: " + data.secret);
      if (url.pathname.startsWith("/test-asset/")) {
        const path = decodeURIComponent(url.pathname.slice("/test-asset/".length));
        log.downloads.push(path);
        log.peak = Math.max(log.peak, ++log.active);
        trace();
        if (data.mode === "stall" && ["assets/test-0.txt", "assets/test-2.txt"].includes(path))
          return new Promise(() => {});
        while (data.mode === "race" && !existsSync(data.release)) {
          init.signal?.throwIfAborted();
          await new Promise((done) => setTimeout(done, 10));
        }
        await new Promise((done) => setTimeout(done, 25));
        log.active--;
        let bytes = Buffer.from(data.bodies[path], "base64");
        if (path === "assets/test-5.txt" && data.mode === "checksum")
          bytes[0] ^= 1;
        if (path === "assets/test-5.txt" && data.mode === "size")
          bytes = Buffer.concat([bytes, Buffer.from("test-extra")]);
        return new Response(bytes);
      }
      if (url.pathname !== pathname) throw new Error("Unexpected fake endpoint");
      if (init.method === "GET") return new Response(null, { status: 405 });
      const { id, method, params } = JSON.parse(init.body);
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      const answer = (result) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize") return answer({
        protocolVersion: params.protocolVersion, serverInfo: { name: "test-server", version: "1" },
        capabilities: { tools: {} },
      });
      const args = params.arguments;
      if (Boolean(args.caller) !== (data.auth === "key")) throw new Error("Wrong caller mode");
      let output;
      switch (params.name) {
        case "skills_list": {
          if (data.mode === "stall-list") {
            setInterval(() => {}, 30_000);
            return new Promise(() => {});
          }
          const { description, ...listed } = data.skill;
          listed.workspaceId = args.workspace.id;
          output = {
            requestId: "test-list", nextCursor: null,
            workspace: { id: args.workspace.id, slug: data.skill.workspaceSlug, name: "Test Workspace", kind: "personal" },
            skills: data.mode === "missing" ? [] : [{
              ...listed, summary: description, archivedAt: null, updatedAt: data.version.createdAt,
              currentVersion: { id: data.version.id, semanticVersion: data.version.semanticVersion },
            }],
          };
          data.skill.workspaceId = args.workspace.id;
          break;
        }
        case "skill_retrieve":
          log.selectors.push(args.version);
          trace();
          output = {
            requestId: "test-retrieve", skill: data.skill, version: data.version,
            instructions: data.instructions, files: data.files, context: null,
          };
          break;
        case "skill_asset_retrieve":
          if (args.version.selector !== "versionId" || args.version.versionId !== data.version.id)
            throw new Error("Asset was not pinned to its version");
          output = {
            ...data.files.find((file) => file.path === args.path),
            requestId: "test-asset", skillId: data.skill.id, versionId: data.version.id,
            bundleDigest: data.version.digest, delivery: "authenticated_download",
            url: origin + "/test-asset/" + encodeURIComponent(args.path),
            expiresAt: data.version.createdAt,
          };
          break;
        default: throw new Error("Unexpected fake tool");
      }
      return answer({ structuredContent: output, content: [] });
    };
  `,
  );
  const dir = join(root, "fetched");
  const args = (...extra: string[]) => [
    "--import",
    fake,
    cli,
    "--home",
    join(root, "state"),
    "--project",
    project,
    "fetch",
    skill.slug,
    dir,
    ...extra,
  ];
  const env = {
    ...process.env,
    PATH: bin + ":" + process.env.PATH,
    SKILLPLANE_TEST_CREDENTIAL: credential,
    NODE_NO_WARNINGS: "1",
  };
  return {
    dir,
    release: () => writeFileSync(release, ""),
    stages: () =>
      readdirSync(root).filter((file) => file.startsWith(".skillplane-fetch-")),
    trace: () =>
      JSON.parse(readFileSync(trace, "utf8")) as {
        peak: number;
        selectors: unknown[];
        downloads: string[];
      },
    run: (...extra: string[]) =>
      spawnSync(process.execPath, args(...extra), {
        encoding: "utf8",
        timeout: 6_000,
        killSignal: "SIGKILL",
        env,
      }),
    start: (...extra: string[]) => spawn(process.execPath, args(...extra), { env }),
  };
}

it("fetches 12 exact files with eight concurrent downloads and prints the exact note", () => {
  const run = fixture("ok");
  const result = run.run("--version", "1.0.0", "--digest", bundle.digest);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(readFileSync(join(run.dir, FETCH_NOTE), "utf8"));
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(result.stdout)).toEqual({
    skillId,
    slug: skill.slug,
    workspace,
    versionId,
    semanticVersion: "1.0.0",
    digest: bundle.digest,
    dir: run.dir,
    files: bundle.manifest.files.map(({ path, sha256 }) => ({ path, sha256 })),
  });
  expect(bundle.files.size).toBe(12);
  for (const [path, bytes] of bundle.files)
    expect(readFileSync(join(run.dir, path))).toEqual(Buffer.from(bytes));
  expect(run.trace()).toMatchObject({
    peak: 8,
    selectors: [{ selector: "semanticVersion", semanticVersion: "1.0.0" }],
  });
  expect(run.trace().downloads).toHaveLength(11);
  expect(run.stages()).toEqual([]);
  expect(result.stderr).toContain("Downloading");
  expect(result.stdout + result.stderr).not.toContain(secret);
});

it.each([
  ["signed-out", 3, "fetch_signed_out"],
  ["missing", 4, "fetch_not_found"],
  ["network", 5, "fetch_network"],
  ["checksum", 6, "fetch_checksum"],
  ["size", 6, "fetch_checksum"],
  ["stall", 7, "fetch_timeout"],
] as const)("reports %s with exit code %i and cleans up", (mode, exitCode, code) => {
  const run = fixture(mode);
  const result = run.run("--timeout", "0.9");
  expect(result.status, result.stderr).toBe(exitCode);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toContain(secret);
  const last = result.stderr.trim().split("\n").at(-1) ?? "";
  expect(JSON.parse(last)).toMatchObject({ error: code });
  if (mode === "stall") {
    expect(JSON.parse(last)).toMatchObject({
      message: expect.stringContaining("assets/test-2.txt"),
    });
    expect(run.trace().downloads).toHaveLength(11);
  }
  expect(existsSync(run.dir)).toBe(false);
  expect(run.stages()).toEqual([]);
});

it.each([
  ["assets/test-0.txt", "assets/TEST-1.txt", "fetch_path_collision"],
  ["assets/test-0.txt", "assets/../../escape.txt", "fetch_path_invalid"],
] as const)(
  "refuses an unsafe manifest before downloading %s",
  (original, unsafe, code) => {
    const run = fixture("ok", (path) => (path === original ? unsafe : path));
    const result = run.run("--manifest-only");
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(code);
    expect(run.trace().downloads).toEqual([]);
    expect(existsSync(run.dir)).toBe(false);
    expect(run.stages()).toEqual([]);
  },
);

it("fetches a path from a configured mount into an empty folder and marks the note partial", () => {
  const run = fixture("ok");
  const path = "assets/test-0.txt";
  mkdirSync(run.dir);
  const result = run.run(
    "--workspace",
    "test-mount",
    "--path",
    path,
    "--version",
    versionId,
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(readFileSync(join(run.dir, FETCH_NOTE), "utf8"));
  expect(JSON.parse(result.stdout)).toMatchObject({
    partial: true,
    workspace: { ...workspace, id: "test-mounted-workspace" },
    files: expect.arrayContaining([{ path, sha256: expect.any(String) }]),
  });
  expect(readdirSync(run.dir).sort()).toEqual([FETCH_NOTE, "assets"]);
  expect(readdirSync(join(run.dir, "assets"))).toEqual(["test-0.txt"]);
  expect(run.trace()).toMatchObject({
    downloads: [path],
    selectors: [{ selector: "versionId", versionId }],
  });
});

it("uses browser sign-in to fetch only the manifest and marks it partial", () => {
  const run = fixture("ok", undefined, "oauth");
  const result = run.run("--manifest-only");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(readFileSync(join(run.dir, FETCH_NOTE), "utf8"));
  expect(readdirSync(run.dir)).toEqual([FETCH_NOTE]);
  expect(JSON.parse(result.stdout)).toMatchObject({ partial: true });
  expect(run.trace()).toMatchObject({
    downloads: [],
    selectors: [{ selector: "current" }],
  });
  expect(result.stdout + result.stderr).not.toContain(secret);
});

it("refuses a nonempty destination without disturbing its contents", () => {
  const run = fixture("ok");
  mkdirSync(run.dir);
  const file = join(run.dir, "test-existing.txt");
  writeFileSync(file, "test-existing");
  const result = run.run();
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("fetch_destination_not_empty");
  expect(readdirSync(run.dir)).toEqual(["test-existing.txt"]);
  expect(readFileSync(file, "utf8")).toBe("test-existing");
  expect(run.stages()).toEqual([]);
});

it("applies the deadline to the initial workspace lookup", () => {
  const run = fixture("stall-list");
  const result = run.run("--timeout", "0.4");
  expect(result.status, result.stderr).toBe(7);
  expect(result.stderr).toContain("Fetch timed out.");
  expect(existsSync(run.dir)).toBe(false);
  expect(run.stages()).toEqual([]);
});

it("refuses a digest that does not match the selected version before downloading", () => {
  const run = fixture("ok");
  const result = run.run(
    "--digest",
    bundle.digest.replace(/.$/, (last) => (last === "0" ? "1" : "0")),
  );
  expect(result.status, result.stderr).toBe(6);
  expect(run.trace().downloads).toEqual([]);
  expect(existsSync(run.dir)).toBe(false);
  expect(run.stages()).toEqual([]);
});

function watch(child: ReturnType<ReturnType<typeof fixture>["start"]>) {
  let stderr = "";
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    stdout += text;
  });
  const ready = new Promise<boolean>((resolve) => {
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
      if (stderr.includes("Downloading")) resolve(true);
    });
    child.once("close", () => resolve(false));
  });
  const closed = new Promise<{
    status: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
    stdout: string;
  }>((resolve) =>
    child.once("close", (status, signal) =>
      resolve({ status, signal, stderr, stdout }),
    ),
  );
  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  return { ready, closed };
}

it("commits only one of two competing writers", async () => {
  const run = fixture("race");
  const first = watch(run.start("--timeout", "4"));
  const second = watch(run.start("--timeout", "4"));
  expect(await Promise.all([first.ready, second.ready])).toEqual([true, true]);
  expect(run.stages()).toHaveLength(2);
  run.release();
  const results = await Promise.all([first.closed, second.closed]);
  expect(results.map((item) => item.status).sort()).toEqual([0, 1]);
  expect(results.find((item) => item.status === 0)?.stdout).toBe(
    readFileSync(join(run.dir, FETCH_NOTE), "utf8"),
  );
  expect(results.find((item) => item.status === 1)?.stderr).toContain(
    "fetch_destination_not_empty",
  );
  expect(run.stages()).toEqual([]);
}, 7_000);

it("removes the temporary sibling on SIGINT and reaps it on a retry after SIGKILL", async () => {
  const run = fixture("stall");
  const startAndSignal = async (signal: NodeJS.Signals) => {
    const child = run.start("--timeout", "4");
    const watcher = watch(child);
    expect(await watcher.ready).toBe(true);
    expect(run.stages()).toHaveLength(1);
    child.kill(signal);
    return watcher.closed;
  };
  const interrupted = await startAndSignal("SIGINT");
  expect(interrupted).toMatchObject({
    status: 1,
    signal: null,
    stderr: expect.stringContaining("fetch_interrupted"),
    stdout: "",
  });
  expect(existsSync(run.dir)).toBe(false);
  expect(run.stages()).toEqual([]);
  expect(await startAndSignal("SIGKILL")).toMatchObject({
    status: null,
    signal: "SIGKILL",
  });
  expect(existsSync(run.dir)).toBe(false);
  expect(run.stages()).toHaveLength(1);
  const retry = run.run("--manifest-only");
  expect(retry.status, retry.stderr).toBe(0);
  expect(run.stages()).toEqual([]);
  expect(readdirSync(run.dir)).toEqual([FETCH_NOTE]);
}, 10_000);
