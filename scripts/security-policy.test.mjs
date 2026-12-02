import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const advisoryUrl = "https://github.com/21nCo/skillplane/security/advisories/new";
const contact = "mailto:security@21n.co";

function linkDestinations(markdown) {
  return new Set(Array.from(markdown.matchAll(/\]\(([^\s)]+)\)/gu), (link) => link[1]));
}

test("the repository publishes its private reporting channels and disclosure terms", async () => {
  const policy = await readFile(new URL("../SECURITY.md", import.meta.url), "utf8");
  const links = linkDestinations(policy);
  for (const url of [
    contact,
    advisoryUrl,
    "https://skillplane.dev/security",
    "https://mcp.skillplane.dev/mcp",
  ]) {
    assert.ok(links.has(url), `Security policy must link to ${url}`);
  }
  for (const deadline of ["within 90 days", "within 14 days"]) {
    assert.ok(policy.includes(deadline), `Security policy must include ${deadline}`);
  }
  assert.doesNotMatch(policy, /\b(?:bounty|SLA)\b/iu);
});

test("the security docs link to private reporting and the repository policy", async () => {
  const docs = await readFile(
    new URL("../docs/content/docs/security.mdx", import.meta.url),
    "utf8",
  );
  const links = linkDestinations(docs);
  assert.ok(links.has(advisoryUrl));
  assert.ok(links.has(contact));
  assert.ok(links.has("https://github.com/21nCo/skillplane/security/policy"));
  assert.doesNotMatch(docs, /use the repository['’]s \[security policy\]/u);
});
