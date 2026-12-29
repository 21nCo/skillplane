<script lang="ts">
  import { resolve } from "$app/paths";
  import { useWorkspaceStore } from "$lib/workspaces/store.svelte.js";

  let { slug, name }: { slug: string; name: string } = $props();
  const workspaces = useWorkspaceStore();
</script>

<a
  href={resolve("/(app)/[workspaceSlug]/skills/[skillSlug]/settings", {
    workspaceSlug: workspaces.active?.slug ?? "",
    skillSlug: slug,
  })}>{name}</a
>
