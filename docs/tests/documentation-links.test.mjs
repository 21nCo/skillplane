import assert from "node:assert/strict";
import { test } from "node:test";
import { documentationXProfile } from "../lib/navigation-links.ts";
import { checkDocumentationXProfile } from "../scripts/check-links.mjs";

test("verifies the configured navigation profile through X Publish", async () => {
  await checkDocumentationXProfile(async (url, options) => {
    assert.equal(url.origin + url.pathname, "https://publish.x.com/oembed");
    assert.equal(url.searchParams.get("url"), documentationXProfile);
    assert.equal(options.redirect, "error");
    return Response.json({ url: documentationXProfile });
  });
});

test("rejects failed responses and metadata for a different profile", async () => {
  await assert.rejects(
    checkDocumentationXProfile(async () => new Response(null, { status: 403 })),
    /X Publish profile status/,
  );
  await assert.rejects(
    checkDocumentationXProfile(async () =>
      Response.json({ url: "https://x.com/test-profile" }),
    ),
    /X Publish returned an unexpected profile/,
  );
});
