import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const advisoryUrl = "https://github.com/21nCo/skillplane/security/advisories/new";
const contact = "security@21n.co";

test("the repository publishes its private reporting channels and disclosure terms", async () => {
  const policy = await readFile(new URL("../SECURITY.md", import.meta.url), "utf8");
  for (const detail of [
    contact,
    advisoryUrl,
    "within 90 days",
    "within 14 days",
    "https://skillplane.dev/security",
  ]) {
    assert.ok(policy.includes(detail), `Security policy must include ${detail}`);
  }
  assert.doesNotMatch(policy, /\b(?:bounty|SLA)\b/iu);
});

test("the security docs link to private reporting and the repository policy", async () => {
  const docs = await readFile(
    new URL("../docs/content/docs/security.mdx", import.meta.url),
    "utf8",
  );
  assert.ok(docs.includes(advisoryUrl));
  assert.ok(docs.includes(contact));
  assert.ok(docs.includes("https://github.com/21nCo/skillplane/security/policy"));
  assert.doesNotMatch(docs, /use the repository['’]s \[security policy\]/u);
});
