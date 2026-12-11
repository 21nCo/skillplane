import type { RuntimeBindings } from "./index.js";

function versionValue(value?: string): string | null {
  return value === "" ? null : (value ?? null);
}

export function buildVersionResponse(bindings?: RuntimeBindings): Response {
  return Response.json(
    {
      tag: versionValue(bindings?.SKILLPLANE_RELEASE_TAG),
      commit: versionValue(bindings?.SKILLPLANE_SOURCE_COMMIT),
      builtAt: versionValue(bindings?.SKILLPLANE_BUILT_AT),
      repository: "https://github.com/21nCo/skillplane",
    },
    { headers: { "cache-control": "no-store" } },
  );
}
