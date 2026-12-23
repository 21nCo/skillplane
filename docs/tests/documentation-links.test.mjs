import assert from "node:assert/strict";
import { test } from "node:test";
import { documentationXProfile } from "../lib/navigation-links.ts";
import { checkDocumentationXProfile } from "../scripts/check-links.mjs";
import { srcsetUrls } from "../scripts/srcset-urls.mjs";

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

test("reads srcset candidates by the HTML source-set rules", () => {
  const dataUrl = "data:image/svg+xml,%3Csvg%3E%3C/svg%3E";
  for (const [srcset, expected] of [
    [`${dataUrl} 1x, /docs/a.png 2x`, [dataUrl, "/docs/a.png"]],
    ["/a.png 1x,/b.png 2x", ["/a.png", "/b.png"]],
    ["/a.png, /b.png 2x", ["/a.png", "/b.png"]],
    ["/a,b.png 1x", ["/a,b.png"]],
    [" \n\t/a.png 1x \n", ["/a.png"]],
    ["", []],
    [" \n ", []],
  ]) {
    assert.deepEqual(srcsetUrls(srcset), expected, JSON.stringify(srcset));
  }
});
