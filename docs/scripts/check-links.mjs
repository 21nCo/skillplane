import assert from "node:assert/strict";
import { documentationXProfile } from "../lib/navigation-links.ts";

export async function checkDocumentationXProfile(fetchProfile = fetch) {
  // X Publish verifies public profiles without making a request to the X website.
  const embed = new URL("https://publish.x.com/oembed");
  embed.searchParams.set("url", documentationXProfile);
  embed.searchParams.set("omit_script", "true");
  const response = await fetchProfile(embed, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(
    response.status,
    200,
    `X Publish profile status for ${documentationXProfile}`,
  );
  const metadata = await response.json();
  assert.equal(
    metadata.url,
    documentationXProfile,
    "X Publish returned an unexpected profile.",
  );
}
