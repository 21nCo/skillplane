<script lang="ts">
  import { resolve } from "$app/paths";
  import { groupRequest, mergeGroupPages, type Group } from "./api.js";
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
    // Called with whether there are badges or a load error to show, so a caller
    // can hide the surrounding labelled panel when there is nothing in it.
    onContentChange?: (hasContent: boolean) => void;
  } = $props();
  let groups = $state<Group[]>([]),
    error = $state("");
  $effect(() => {
    onContentChange?.(groups.length > 0 || Boolean(error));
  });
  let generation = 0;
  $effect(() => {
    const w = workspaceId,
      s = skillId,
      u = userId;
    const request = ++generation;
    error = "";
    groups = [];
    void (async () => {
      try {
        let cursor: string | null = null;
        let all: Group[] = [];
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
          all = mergeGroupPages(all, r.groups);
          cursor = r.nextCursor;
        } while (cursor);
        if (request === generation) groups = all;
      } catch {
        if (request === generation) error = "Groups could not be loaded";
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
