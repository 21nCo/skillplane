<script lang="ts">
  import { resolve } from "$app/paths";
  import { appendGroupPage, groupRequest, type Group } from "./api.js";
  let {
    workspaceId,
    skillId,
    userId,
    workspaceSlug,
    onContentChange,
  }: {
    workspaceId: string;
    skillId?: string;
    userId?: string;
    workspaceSlug: string;
    // The surrounding panel uses these values for its visibility and busy state.
    onContentChange?: (hasContent: boolean, loading: boolean) => void;
  } = $props();
  let groups = $state<Group[]>([]),
    error = $state(""),
    loading = $state(true);
  $effect(() => {
    onContentChange?.(groups.length > 0 || Boolean(error), loading);
  });
  let generation = 0;
  $effect(() => {
    const w = workspaceId,
      s = skillId,
      u = userId;
    const request = ++generation;
    loading = true;
    error = "";
    groups = [];
    void (async () => {
      try {
        let cursor: string | null = null;
        const all = new Map<string, Group>();
        do {
          const q: URLSearchParams = new URLSearchParams({
            ...(s ? { skillId: s } : {}),
            ...(u ? { userId: u } : {}),
            ...(cursor ? { cursor } : {}),
          });
          const r: { groups: Group[]; nextCursor: string | null } = await groupRequest<{
            groups: Group[];
            nextCursor: string | null;
          }>(w, `?${q}`);
          appendGroupPage(all, r.groups);
          cursor = r.nextCursor;
        } while (cursor);
        if (request === generation) groups = [...all.values()];
      } catch {
        if (request === generation) error = "Groups could not be loaded";
      } finally {
        if (request === generation) loading = false;
      }
    })();
    return () => {
      generation++;
    };
  });
</script>

{#if groups.length}<span role="group" aria-label="Skill groups"
    >{#each groups as group (group.id)}<a
        href={resolve("/(app)/[workspaceSlug]/groups", { workspaceSlug })}
        >{group.name}</a
      >{/each}</span
  >{/if}{#if error}<span role="status">{error}</span>{/if}

<style>
  span a {
    margin-right: 0.5rem;
  }
</style>
