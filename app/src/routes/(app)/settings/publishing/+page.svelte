<script lang="ts">
  import { publishingApi } from "$lib/publishing/api.js";
  import PageFrame from "$lib/publishing/PageFrame.svelte";
  import RulePage from "$lib/publishing/RulePage.svelte";
  import { Publishing } from "$lib/publishing/publishing.svelte.js";
  import { useWorkspaceStore } from "$lib/workspaces/store.svelte.js";
  import { untrack } from "svelte";

  const store = useWorkspaceStore();
  const workspaceId = $derived(store.activeId);
  const role = $derived(store.active?.role);
  const page = $derived(
    workspaceId && role ? new Publishing(publishingApi(workspaceId), role) : null,
  );

  $effect(() => {
    if (page) untrack(() => void page?.load());
  });
</script>

<svelte:head>
  <title>Publishing · Skillplane</title>
</svelte:head>

<PageFrame {page}>
  {#if page}<RulePage {page} />{/if}
</PageFrame>
