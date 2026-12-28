import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { viteNodeOptions } from "./lib/vite-node-options.mjs";

const flag = "--experimental-async-context-frame";
const supported = new Set([flag]);

test("adds the supported flag to empty options", () => {
  assert.equal(viteNodeOptions(undefined, supported), flag);
  assert.equal(viteNodeOptions("", supported), flag);
});

test("preserves options and appends the flag even when a quoted value contains its name", () => {
  for (const options of [
    `--title="dev ${flag}" --conditions=development`,
    `--title="${flag}"`,
    String.raw`--title "dev \"${flag}\""`,
  ]) {
    assert.equal(viteNodeOptions(options, supported), `${options} ${flag}`);
  }
});

test("keeps an existing setting for the flag", () => {
  for (const setting of [
    flag,
    `"${flag}"`,
    String.raw`"--experimental-async-context-fram\e"`,
    String.raw`"--no-experimental-async-context-fram\e"`,
    "--experimental_async_context_frame",
    "--no-experimental-async-context-frame",
    `${flag}=false`,
  ]) {
    const options = `${setting} --conditions=development`;
    assert.equal(viteNodeOptions(options, supported), options);
  }
});

test("leaves options alone on a Node version without the flag", () => {
  assert.equal(viteNodeOptions("", new Set()), "");
  assert.equal(
    viteNodeOptions("--conditions=development", new Set()),
    "--conditions=development",
  );
});

const starter = fileURLToPath(new URL("./vite-dev.mjs", import.meta.url));

function viteFixture(t, script) {
  const workspace = mkdtempSync(join(tmpdir(), "skillplane-vite-dev-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const vite = join(workspace, "node_modules", "vite");
  mkdirSync(join(vite, "bin"), { recursive: true });
  writeFileSync(join(vite, "package.json"), '{"name":"vite"}');
  writeFileSync(join(vite, "bin", "vite.js"), script);
  return {
    cwd: workspace,
    env: { ...process.env, NODE_OPTIONS: "--conditions=development" },
  };
}

test("starts workspace Vite with the same Node, arguments, and supported options", (t) => {
  const fixture = viteFixture(
    t,
    `
    console.log(JSON.stringify({ node: process.execPath, args: process.argv.slice(2), options: process.env.NODE_OPTIONS }));
    process.exitCode = 23;
  `,
  );
  const args = ["dev", "--config", "config with spaces.ts", "--port", "5700"];
  const result = spawnSync(process.execPath, [starter, ...args], {
    ...fixture,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 23, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    node: process.execPath,
    args,
    options: process.allowedNodeEnvironmentFlags.has(flag)
      ? `--conditions=development ${flag}`
      : "--conditions=development",
  });
});

test(
  "forwards SIGTERM to Vite and waits for its exit code",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = viteFixture(
      t,
      `
    const keepAlive = setTimeout(() => process.exit(1), 15000);
    process.on("SIGTERM", () => {
      clearTimeout(keepAlive);
      process.exitCode = 24;
    });
    console.log("ready");
  `,
    );
    const launcher = spawn(process.execPath, [starter], {
      ...fixture,
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = once(launcher, "close");
    const [ready] = await once(launcher.stdout, "data", {
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(String(ready).trim(), "ready");
    assert.equal(launcher.kill("SIGTERM"), true);
    assert.deepEqual(await exited, [24, null]);
  },
);

test(
  "relays a process-group SIGTERM once so Vite can shut down",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = viteFixture(
      t,
      `
    const keepAlive = setTimeout(() => process.exit(1), 15000);
    process.once("SIGTERM", () => {
      clearTimeout(keepAlive);
      setTimeout(() => process.exit(24), 200);
    });
    console.log("ready");
  `,
    );
    const launcher = spawn(process.execPath, [starter], {
      ...fixture,
      detached: true,
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = once(launcher, "close");
    const [ready] = await once(launcher.stdout, "data", {
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(String(ready).trim(), "ready");
    process.kill(-launcher.pid, "SIGTERM");
    assert.deepEqual(await exited, [24, null]);
  },
);

test(
  "shuts Vite down when a supervisor kills the launcher",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = viteFixture(
      t,
      `
    const keepAlive = setTimeout(() => process.exit(1), 15000);
    process.once("SIGTERM", () => {
      clearTimeout(keepAlive);
      console.log("stopped");
    });
    console.log("ready");
  `,
    );
    const launcher = spawn(process.execPath, [starter], {
      ...fixture,
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = once(launcher, "close");
    const [ready] = await once(launcher.stdout, "data", {
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(String(ready).trim(), "ready");
    const stopped = once(launcher.stdout, "data", {
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(launcher.kill("SIGKILL"), true);
    assert.equal(String((await stopped)[0]).trim(), "stopped");
    assert.deepEqual(await exited, [null, "SIGKILL"]);
  },
);
