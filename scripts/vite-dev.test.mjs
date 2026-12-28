import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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
    const { Worker } = require("node:worker_threads");
    const worker = new Worker('require("node:worker_threads").parentPort.postMessage("ready")', { eval: true });
    worker.once("message", () => {
      console.log(JSON.stringify({ node: process.execPath, args: process.argv.slice(2), options: process.env.NODE_OPTIONS }));
      process.exitCode = 23;
    });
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

test("runs workbench Vite in the Playwright-managed process", (t) => {
  const fixture = viteFixture(
    t,
    `
    console.log(JSON.stringify({ pid: process.pid, args: process.argv.slice(2), options: process.env.NODE_OPTIONS }));
    process.exitCode = 23;
  `,
  );
  const args = ["--config", "config with spaces.ts"];
  const options = viteNodeOptions(fixture.env.NODE_OPTIONS);
  const result = spawnSync(process.execPath, [starter, "--in-process", ...args], {
    ...fixture,
    env: { ...fixture.env, NODE_OPTIONS: options },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 23, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { pid: result.pid, args, options });
});

test("starts the inspector only in the Vite process for the app dev command", (t) => {
  const fixture = viteFixture(t, 'console.log(require("node:inspector").url());');
  const { scripts } = JSON.parse(
    readFileSync(new URL("../app/package.json", import.meta.url), "utf8"),
  );
  const [, ...args] = scripts.dev.split(" && ").at(-1).split(" ");
  const starterIndex = args.indexOf("../scripts/vite-dev.mjs");
  assert.notEqual(starterIndex, -1);
  args[starterIndex] = starter;
  const result = spawnSync(process.execPath, args, {
    ...fixture,
    env: { ...fixture.env, NODE_OPTIONS: "--inspect=127.0.0.1:0" },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout.trim(), /^ws:\/\/127\.0\.0\.1:/u);
  assert.equal(result.stderr.match(/Debugger listening/g)?.length, 1, result.stderr);
});

function launchVite(fixture, { detached = false } = {}) {
  const launcher = spawn(process.execPath, [starter], {
    ...fixture,
    detached,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(launcher, "close");
  const nextOutput = async () => {
    const [output] = await once(launcher.stdout, "data", {
      signal: AbortSignal.timeout(15_000),
    });
    return String(output).trim();
  };
  return { launcher, exited, nextOutput };
}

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
    const { launcher, exited, nextOutput } = launchVite(fixture);
    assert.equal(await nextOutput(), "ready");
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
    const { launcher, exited, nextOutput } = launchVite(fixture, { detached: true });
    assert.equal(await nextOutput(), "ready");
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
    const { launcher, exited, nextOutput } = launchVite(fixture);
    assert.equal(await nextOutput(), "ready");
    const stopped = nextOutput();
    assert.equal(launcher.kill("SIGKILL"), true);
    assert.equal(await stopped, "stopped");
    assert.deepEqual(await exited, [null, "SIGKILL"]);
  },
);

test(
  "relays stop signals to Vite and its process group",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
      const descendant = `
      const keepAlive = setTimeout(() => process.exit(1), 15000);
      process.on("${signal}", () => {
        clearTimeout(keepAlive);
        console.log("descendant stopped");
      });
      console.log("descendant ready");
    `;
      const fixture = viteFixture(
        t,
        `
      const { spawn } = require("node:child_process");
      spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: "inherit" });
    `,
      );
      const { launcher, exited, nextOutput } = launchVite(fixture);
      assert.equal(await nextOutput(), "descendant ready");
      const stopped = nextOutput();
      assert.equal(launcher.kill(signal), true);
      assert.equal(await stopped, "descendant stopped");
      assert.deepEqual(await exited, [128 + constants.signals[signal], null]);
    }
  },
);

async function waitForSuspension(launcher, vitePid) {
  assert.ok(Number.isInteger(vitePid) && vitePid > 0);
  const deadline = Date.now() + 5_000;
  for (const pid of [launcher.pid, vitePid]) {
    let stopped = false;
    while (!stopped && Date.now() < deadline) {
      const status = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 1_000,
      });
      assert.ifError(status.error);
      stopped = status.stdout.trim().startsWith("T");
      if (!stopped) await delay(25);
    }
    assert.ok(stopped, `Process ${pid} was not suspended`);
  }
}

test(
  "suspends and resumes Vite with the launcher",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = viteFixture(
      t,
      `
      setTimeout(() => process.exit(1), 15000);
      process.on("SIGCONT", () => process.exit(24));
      console.log(process.pid);
    `,
    );
    const { launcher, exited, nextOutput } = launchVite(fixture);
    const vitePid = Number(await nextOutput());
    assert.equal(launcher.kill("SIGTSTP"), true);
    try {
      await waitForSuspension(launcher, vitePid);
    } finally {
      launcher.kill("SIGCONT");
    }
    assert.deepEqual(await exited, [24, null]);
  },
);

test(
  "shuts down Vite when the suspended launcher is killed",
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
      console.log(process.pid);
    `,
    );
    const { launcher, exited, nextOutput } = launchVite(fixture);
    const vitePid = Number(await nextOutput());
    assert.equal(launcher.kill("SIGTSTP"), true);
    await waitForSuspension(launcher, vitePid);
    const stopped = nextOutput();
    assert.equal(launcher.kill("SIGKILL"), true);
    assert.equal(await stopped, "stopped");
    assert.deepEqual(await exited, [null, "SIGKILL"]);
  },
);

test(
  "shuts down suspended Vite when its supervisor is killed",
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
      console.log(process.pid + " " + process.ppid);
    `,
    );
    const { launcher, exited, nextOutput } = launchVite(fixture);
    const [vitePid, supervisorPid] = (await nextOutput()).split(" ").map(Number);
    try {
      assert.equal(launcher.kill("SIGTSTP"), true);
      await waitForSuspension(launcher, vitePid);
      const stopped = nextOutput();
      process.kill(supervisorPid, "SIGKILL");
      assert.equal(await stopped, "stopped");
    } finally {
      launcher.kill("SIGCONT");
      try {
        // Without its supervisor, a Vite that stayed suspended gets no relayed signal.
        process.kill(vitePid, "SIGKILL");
      } catch (error) {
        assert.equal(error.code, "ESRCH");
      }
    }
    assert.deepEqual(await exited, [128 + constants.signals.SIGKILL, null]);
  },
);
