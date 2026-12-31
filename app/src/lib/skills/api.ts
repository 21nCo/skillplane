import {
  apiRequest,
  jsonBody,
  SkillplaneApiError,
  type ApiErrorBody,
} from "$lib/api/client.js";
import type {
  AmendmentPolicy,
  AmendmentReviewDetail,
  AmendmentReviewStatus,
  PublicSkill,
  SemanticBump,
  Skill,
  SkillArchiveFilter,
  SkillKind,
  SkillPage,
  SkillVersion,
  SkillVersionDiff,
  SkillVisibility,
} from "./types.js";
import type { WorkspaceLimit } from "$lib/publishing/model.js";
import {
  getSkillBySlugWithDatafn,
  getSkillVersionWithDatafn,
  getSkillWithDatafn,
  listSkillsWithDatafn,
  listSkillVersionsWithDatafn,
} from "./datafn.js";

interface CreateSkillResult {
  readonly skill: Skill;
  readonly version: SkillVersion;
}

function workspaceHeaders(workspaceId: string, idempotencyKey?: string): Headers {
  const headers = new Headers({ "x-skillplane-workspace-id": workspaceId });
  if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
  return headers;
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export async function listSkills(options: {
  /** Defaults to skills so instructions never reach a skill-only surface. */
  readonly kind?: SkillKind;
  readonly groupId?: string;
  readonly sourceId?: string;
  readonly workspaceId: string;
  readonly query?: string;
  readonly visibility?: readonly SkillVisibility[];
  readonly archive?: SkillArchiveFilter;
  readonly cursor?: string | null;
  readonly limit?: number;
}): Promise<SkillPage> {
  const kind = options.kind ?? "skill";
  if (options.groupId || options.sourceId) {
    const q = new URLSearchParams({
      kind,
      ...(options.groupId ? { groupId: options.groupId } : {}),
      ...(options.sourceId ? { sourceId: options.sourceId } : {}),
      state: options.archive ?? "active",
      limit: String(options.limit ?? 20),
    });
    if (options.query) q.set("q", options.query);
    if (options.cursor) q.set("cursor", options.cursor);
    for (const v of options.visibility ?? []) q.append("visibility", v);
    return apiRequest<SkillPage>(
      `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/skills?${q}`,
      { headers: workspaceHeaders(options.workspaceId) },
    );
  }
  return listSkillsWithDatafn({ ...options, kind });
}

export async function getSkillBySlug(
  workspaceId: string,
  skillSlug: string,
): Promise<Skill> {
  return getSkillBySlugWithDatafn(workspaceId, skillSlug);
}

export async function getPublicSkill(
  workspaceSlug: string,
  skillSlug: string,
): Promise<PublicSkill> {
  return apiRequest<PublicSkill>(
    `/api/v1/skills/public/${encodeURIComponent(
      workspaceSlug,
    )}/${encodeURIComponent(skillSlug)}`,
  );
}

export async function createSkill(options: {
  readonly workspaceId: string;
  readonly bundleBase64: string;
  readonly visibility: SkillVisibility;
  readonly idempotencyKey: string;
}): Promise<CreateSkillResult> {
  return apiRequest<CreateSkillResult>(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/skills`,
    {
      method: "POST",
      headers: workspaceHeaders(options.workspaceId, options.idempotencyKey),
      ...jsonBody({
        bundleBase64: options.bundleBase64,
        visibility: options.visibility,
      }),
    },
  );
}

export async function getSkill(workspaceId: string, skillId: string): Promise<Skill> {
  return getSkillWithDatafn(workspaceId, skillId);
}

export async function listSkillVersions(
  workspaceId: string,
  skillId: string,
): Promise<readonly SkillVersion[]> {
  return listSkillVersionsWithDatafn(workspaceId, skillId);
}

export async function getSkillVersion(
  workspaceId: string,
  skillId: string,
  versionId: string,
): Promise<SkillVersion> {
  return getSkillVersionWithDatafn(workspaceId, skillId, versionId);
}

export async function getSkillDiff(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly fromVersionId: string;
  readonly toVersionId: string;
}): Promise<SkillVersionDiff> {
  const query = new URLSearchParams({
    from: options.fromVersionId,
    to: options.toVersionId,
  });
  const data = await apiRequest<{ diff: SkillVersionDiff }>(
    `/api/v1/skills/${encodeURIComponent(options.skillId)}/diff?${query.toString()}`,
    { headers: workspaceHeaders(options.workspaceId) },
  );
  return data.diff;
}

async function rawFileRequest(path: string, workspaceId?: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, {
      credentials: "include",
      headers: workspaceId ? workspaceHeaders(workspaceId) : undefined,
    });
  } catch {
    throw new SkillplaneApiError(0, {
      code: "NETWORK_UNAVAILABLE",
      message: "Skillplane could not be reached. Check your connection and retry.",
      requestId: "",
    });
  }
  if (response.ok) return response;
  let body: ApiErrorBody | undefined;
  try {
    const envelope = (await response.json()) as {
      readonly ok?: boolean;
      readonly error?: ApiErrorBody;
    };
    body = envelope.error;
  } catch {
    body = undefined;
  }
  throw new SkillplaneApiError(response.status, body);
}

export async function getSkillFile(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly versionId: string;
  readonly path: string;
}): Promise<Response> {
  return rawFileRequest(
    `/api/v1/skills/${encodeURIComponent(
      options.skillId,
    )}/versions/${encodeURIComponent(options.versionId)}/files/${encodePath(
      options.path,
    )}`,
    options.workspaceId,
  );
}

/** Instructions keep their document in AGENTS.md; they have no SKILL.md. */
export async function getInstructionsDocument(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly versionId: string;
}): Promise<string> {
  const response = await getSkillFile({ ...options, path: "AGENTS.md" });
  return response.text();
}

export async function getSkillRepairBundle(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly versionId: string;
}): Promise<Uint8Array> {
  const response = await rawFileRequest(
    `/api/v1/skills/${encodeURIComponent(
      options.skillId,
    )}/versions/${encodeURIComponent(options.versionId)}/repair-bundle`,
    options.workspaceId,
  );
  return new Uint8Array(await response.arrayBuffer());
}

export async function getPublicSkillFile(options: {
  readonly skillId: string;
  readonly versionId: string;
  readonly path: string;
}): Promise<Response> {
  return rawFileRequest(
    `/api/v1/skills/${encodeURIComponent(
      options.skillId,
    )}/versions/${encodeURIComponent(options.versionId)}/files/${encodePath(
      options.path,
    )}`,
  );
}

export async function createSkillCandidate(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly baseVersionId: string;
  readonly proposedBump: SemanticBump;
  readonly changeSummary: string;
  readonly bundleBase64: string;
  readonly idempotencyKey: string;
}): Promise<SkillVersion> {
  const data = await apiRequest<{ version: SkillVersion }>(
    `/api/v1/skills/${encodeURIComponent(options.skillId)}/versions`,
    {
      method: "POST",
      headers: workspaceHeaders(options.workspaceId, options.idempotencyKey),
      ...jsonBody({
        bundleBase64: options.bundleBase64,
        baseVersionId: options.baseVersionId,
        proposedBump: options.proposedBump,
        changeSummary: options.changeSummary,
      }),
    },
  );
  return data.version;
}

export async function publishCandidate(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly versionId: string;
  readonly idempotencyKey: string;
}): Promise<SkillVersion> {
  const data = await apiRequest<{ version: SkillVersion }>(
    `/api/v1/skills/${encodeURIComponent(
      options.skillId,
    )}/candidates/${encodeURIComponent(options.versionId)}/approve`,
    {
      method: "POST",
      headers: workspaceHeaders(options.workspaceId, options.idempotencyKey),
    },
  );
  return data.version;
}

export async function rejectCandidate(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly versionId: string;
  readonly reason: string;
  readonly idempotencyKey: string;
}): Promise<SkillVersion> {
  const data = await apiRequest<{ version: SkillVersion }>(
    `/api/v1/skills/${encodeURIComponent(
      options.skillId,
    )}/candidates/${encodeURIComponent(options.versionId)}/reject`,
    {
      method: "POST",
      headers: workspaceHeaders(options.workspaceId, options.idempotencyKey),
      ...jsonBody({ reason: options.reason }),
    },
  );
  return data.version;
}

export async function setSkillVisibility(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly visibility: SkillVisibility;
  readonly idempotencyKey: string;
}): Promise<Skill> {
  const data = await apiRequest<{ skill: Skill }>(
    `/api/v1/skills/${encodeURIComponent(options.skillId)}`,
    {
      method: "PATCH",
      headers: workspaceHeaders(options.workspaceId, options.idempotencyKey),
      ...jsonBody({ visibility: options.visibility }),
    },
  );
  return data.skill;
}

export async function setSkillArchived(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly archived: boolean;
  readonly idempotencyKey: string;
}): Promise<Skill> {
  const data = await apiRequest<{ skill: Skill }>(
    `/api/v1/skills/${encodeURIComponent(options.skillId)}/${
      options.archived ? "archive" : "restore"
    }`,
    {
      method: "POST",
      headers: workspaceHeaders(options.workspaceId, options.idempotencyKey),
    },
  );
  return data.skill;
}

export async function listAmendmentReviews(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly status?: AmendmentReviewStatus | "all";
  readonly proposedVersionId?: string;
}): Promise<readonly AmendmentReviewDetail[]> {
  const query = new URLSearchParams({ status: options.status ?? "all" });
  if (options.proposedVersionId !== undefined) {
    query.set("proposedVersionId", options.proposedVersionId);
  }
  const data = await apiRequest<{ reviews: readonly AmendmentReviewDetail[] }>(
    `/api/v1/skills/${encodeURIComponent(options.skillId)}/candidates?${query.toString()}`,
    { headers: workspaceHeaders(options.workspaceId) },
  );
  return data.reviews;
}

export async function getAmendmentReview(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly reviewId: string;
}): Promise<AmendmentReviewDetail> {
  return apiRequest<AmendmentReviewDetail>(
    `/api/v1/skills/${encodeURIComponent(
      options.skillId,
    )}/candidates/${encodeURIComponent(options.reviewId)}`,
    { headers: workspaceHeaders(options.workspaceId) },
  );
}

export async function decideAmendmentReview(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly reviewId: string;
  readonly decision: "approve" | "reject";
  readonly reason: string;
  readonly idempotencyKey: string;
}): Promise<AmendmentReviewDetail> {
  return apiRequest<AmendmentReviewDetail>(
    `/api/v1/skills/${encodeURIComponent(
      options.skillId,
    )}/reviews/${encodeURIComponent(options.reviewId)}/${options.decision}`,
    {
      method: "POST",
      headers: workspaceHeaders(options.workspaceId, options.idempotencyKey),
      ...jsonBody({ reason: options.reason }),
    },
  );
}

export async function getAmendmentPolicy(options: {
  readonly workspaceId: string;
  readonly skillId: string;
}): Promise<AmendmentPolicy> {
  const data = await apiRequest<{ policy: AmendmentPolicy }>(
    `/api/v1/skills/${encodeURIComponent(options.skillId)}/amendment-policy`,
    { headers: workspaceHeaders(options.workspaceId) },
  );
  return data.policy;
}

export interface EffectiveAmendmentPolicy {
  readonly policy: AmendmentPolicy;
  readonly effectivePolicy: AmendmentPolicy;
  readonly workspaceRule: WorkspaceLimit | null;
}

export function getEffectiveAmendmentPolicy(options: {
  readonly workspaceId: string;
  readonly skillId: string;
}): Promise<EffectiveAmendmentPolicy> {
  return apiRequest<EffectiveAmendmentPolicy>(
    `/api/v1/skills/${encodeURIComponent(options.skillId)}/amendment-policy?includeEffective=true`,
    { headers: workspaceHeaders(options.workspaceId) },
  );
}

export async function updateAmendmentPolicy(options: {
  readonly workspaceId: string;
  readonly skillId: string;
  readonly policy: AmendmentPolicy;
  readonly expectedPolicy?: AmendmentPolicy;
  readonly idempotencyKey: string;
}): Promise<AmendmentPolicy> {
  const data = await apiRequest<{ policy: AmendmentPolicy }>(
    `/api/v1/skills/${encodeURIComponent(options.skillId)}/amendment-policy`,
    {
      method: "PUT",
      headers: workspaceHeaders(options.workspaceId, options.idempotencyKey),
      ...jsonBody({ policy: options.policy, expectedPolicy: options.expectedPolicy }),
    },
  );
  return data.policy;
}
