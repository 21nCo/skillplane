import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const read = (file) =>
  readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
const checks = read("pull-request.yml");
const deployment = read("deploy-cloudflare-dev.yml");

/** The lines of one job, without its steps. */
function jobHead(text, name) {
  const [, rest] = text.split(`\n  ${name}:\n`);
  assert.ok(rest, `job ${name} exists`);
  return rest.split(/\n {2}\S|\n {4}steps:/)[0];
}

describe("merge queue", () => {
  it("starts the checks for every pull request and every queue commit", () => {
    for (const text of [checks, deployment]) {
      const triggers = text.slice(
        text.indexOf("\non:\n"),
        text.indexOf("\npermissions:\n"),
      );
      // No path or branch filter: a required check that does not report blocks the merge.
      assert.match(triggers, /\n {2}pull_request:\n(?! {4})/);
      assert.match(triggers, /\n {2}merge_group:\n {4}types: \[checks_requested\]\n/);
    }
  });

  it("reports the checks under their job names, on both events", () => {
    for (const name of ["ui-kit-components", "verify", "browser"])
      assert.doesNotMatch(jobHead(checks, name), /^ {4}(?:name|if|needs):/m);
    const build = jobHead(deployment, "build");
    assert.doesNotMatch(build, /^ {4}(?:name|needs):/m);
    assert.ok(
      build.includes(
        "    if: ${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' }}",
      ),
    );
  });

  it("compares a queue commit with the commit it is built on", () => {
    assert.ok(
      checks.includes(
        "          BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}\n",
      ),
    );
  });

  it("never deploys, and never waits in the deploy's concurrency group", () => {
    assert.ok(
      jobHead(deployment, "deploy").includes("github.ref == 'refs/heads/dev' }}"),
    );
    assert.ok(
      deployment.includes(
        "|| github.event_name == 'merge_group' && format('dev-build-{0}', github.ref) || 'deploy-cloudflare-dev' }}\n",
      ),
    );
  });
});
