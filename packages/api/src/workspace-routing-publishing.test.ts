import { describe, expect, it } from "vitest";
import { classifyApiScope } from "./workspace-routing.js";

describe("API scope of the publishing paths", () => {
  it.each(["publishing-rule", "waiting-changes", "review-notice"])(
    "routes %s to the workspace's region",
    (path) => {
      expect(
        classifyApiScope(
          new Request(
            `http://localhost:5700/api/v1/workspaces/workspace%3Aone/${path}`,
          ),
        ),
      ).toEqual({ kind: "workspace", workspaceId: "workspace:one" });
    },
  );
});
