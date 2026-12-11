import { SkillplaneApiError } from "$lib/api/client.js";
import { withWorkspaceDatafnReadClient } from "$lib/datafn/client.js";
import type { DatafnRecord } from "$lib/datafn/records.js";
import type { AnalyticsSnapshot } from "./types.js";

export function getAnalytics(options: {
  readonly workspaceId: string;
  readonly from: string;
  readonly to: string;
  readonly skillId?: string;
}): Promise<AnalyticsSnapshot> {
  const { workspaceId, from, to, skillId } = options;
  return withWorkspaceDatafnReadClient(workspaceId, async (client) => {
    if (skillId) {
      const skill = await client.skills.query({
        select: ["id"],
        filters: { id: skillId },
        limit: 1,
      });
      if (skill.data.length === 0) {
        throw new SkillplaneApiError(404, {
          code: "SKILL_NOT_FOUND",
          message: "The skill was not found",
          requestId: "",
        });
      }
    }
    const result = await client.analyticsSnapshots.query({
      select: ["snapshot"],
      filters: { skillId: skillId ?? "", from, to },
      limit: 1,
    });
    const row: DatafnRecord | undefined = result.data.at(0);
    const snapshot = row?.snapshot;
    if (!snapshot) {
      throw new SkillplaneApiError(400, {
        code: "VALIDATION_FAILED",
        message: "Enter an ordered analytics date range of at most 366 days",
        requestId: "",
      });
    }
    return snapshot as AnalyticsSnapshot;
  });
}
