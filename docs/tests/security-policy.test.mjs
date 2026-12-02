import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createMarkdownRenderer } from "fumadocs-core/content/md";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

test("the repository publishes its private reporting channels and disclosure terms", async () => {
  const policy = await readFile(new URL("../../SECURITY.md", import.meta.url), "utf8");
  const { MarkdownServer } = createMarkdownRenderer();
  const links = new Set();
  const document = await MarkdownServer({
    children: policy,
    components: {
      a(props) {
        links.add(props.href);
        return createElement("a", props);
      },
    },
  });
  renderToStaticMarkup(document);
  for (const url of [
    "mailto:security@21n.co",
    "https://github.com/21nCo/skillplane/security/advisories/new",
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
