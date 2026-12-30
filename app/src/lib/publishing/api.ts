import { workspaceResourceRequest } from "$lib/api/client.js";
import { updateAmendmentPolicy } from "$lib/skills/api.js";
import type { AmendmentPolicy } from "$lib/skills/types.js";
import type {
  AccessKey,
  SkillUse,
  StoredWorkspaceRule,
  WaitingChange,
  WorkspaceRule,
} from "./model.js";

export type SkillView = "use" | "above";

export interface SkillPage {
  readonly skills: readonly SkillUse[];
  readonly skillRevision: string;
  readonly total: number;
  readonly aboveTotal: number;
  readonly nextCursor: string | null;
}

export interface WaitingPage {
  readonly changes: readonly WaitingChange[];
  readonly total: number;
  readonly nextCursor: string | null;
}

export interface RuleWrite {
  readonly rule: WorkspaceRule | null;
  readonly expectedUpdatedAt: string | null;
  readonly expectedSkillRevision?: string;
}

export interface PublishingApi {
  getRule(): Promise<StoredWorkspaceRule | null>;
  getKeys(): Promise<readonly AccessKey[]>;
  getSkills(view: SkillView, cursor: string | null, limit?: number): Promise<SkillPage>;
  getWaiting(cursor: string | null): Promise<WaitingPage>;
  putRule(body: RuleWrite, idempotencyKey: string): Promise<StoredWorkspaceRule | null>;
  putPolicy(
    id: string,
    policy: AmendmentPolicy,
    expectedPolicy: AmendmentPolicy,
    idempotencyKey: string,
  ): Promise<void>;
}

export function publishingApi(workspaceId: string): PublishingApi {
  return {
    async getRule() {
      const { rule } = await workspaceResourceRequest<{
        rule: StoredWorkspaceRule | null;
      }>(workspaceId, "publishing-rule");
      return rule;
    },
    async getKeys() {
      const { servicePrincipals } = await workspaceResourceRequest<{
        servicePrincipals: AccessKey[];
      }>(workspaceId, "service-principals");
      return servicePrincipals;
    },
    getSkills(view, cursor, limit) {
      const query = new URLSearchParams({ view });
      if (limit) query.set("limit", String(limit));
      if (cursor) query.set("cursor", cursor);
      return workspaceResourceRequest<SkillPage>(
        workspaceId,
        "publishing-rule",
        `/skills?${query}`,
      );
    },
    getWaiting(cursor) {
      const query = new URLSearchParams({ limit: "10" });
      if (cursor) query.set("cursor", cursor);
      return workspaceResourceRequest<WaitingPage>(
        workspaceId,
        "waiting-changes",
        `?${query}`,
      );
    },
    async putRule(body, key) {
      const { rule } = await workspaceResourceRequest<{
        rule: StoredWorkspaceRule | null;
      }>(workspaceId, "publishing-rule", "", "PUT", body, key);
      return rule;
    },
    async putPolicy(id, policy, expectedPolicy, key) {
      await updateAmendmentPolicy({
        workspaceId,
        skillId: id,
        policy,
        expectedPolicy,
        idempotencyKey: key,
      });
    },
  };
}
