import { apiRequest, jsonBody } from "$lib/api/client.js";
export interface Group {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  revision: number;
  archivedAt: string | null;
}
export interface Member {
  userId: string;
  role: string;
  displayName: string | null;
  email: string | null;
}
export function groupRequest<T>(
  workspaceId: string,
  path = "",
  method = "GET",
  body?: unknown,
  idempotencyKey = crypto.randomUUID(),
) {
  return apiRequest<T>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/groups${path}`,
    {
      method,
      headers: {
        "x-skillplane-workspace-id": workspaceId,
        "idempotency-key": idempotencyKey,
      },
      ...(body === undefined ? {} : jsonBody(body)),
    },
  );
}
// Group lists page by name, so a group renamed between two page requests can come
// back on both pages. Merge pages by id, keeping the first position and the
// newest data, so keyed lists never see a duplicate.
export function mergeGroupPages<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
): T[] {
  const merged = [...existing];
  const index = new Map(merged.map((group, i) => [group.id, i]));
  for (const group of incoming) {
    const at = index.get(group.id);
    if (at === undefined) {
      index.set(group.id, merged.length);
      merged.push(group);
    } else merged[at] = group;
  }
  return merged;
}
