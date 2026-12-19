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
// back on both pages. A repeated group takes its newer position and data from the
// later page, so keyed lists never see a duplicate and stay in name order.
export function appendGroupPage<T extends { id: string }>(
  groups: Map<string, T>,
  page: readonly T[],
): void {
  for (const group of page) {
    groups.delete(group.id);
    groups.set(group.id, group);
  }
}

export function mergeGroupPages<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
): T[] {
  const groups = new Map(existing.map((group) => [group.id, group]));
  appendGroupPage(groups, incoming);
  return [...groups.values()];
}
