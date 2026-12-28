<script lang="ts">
  import { capturePostHog } from "$lib/analytics/posthog.client.js";
  import type { WorkspaceStore } from "$lib/workspaces/store.svelte.js";
  import { Select } from "@skillplane/ui";

  let { store }: { store: WorkspaceStore } = $props();
  const options = $derived(
    store.workspaces.map(({ id, name, role }) => ({ value: id, label: `${name} · ${role}` })),
  );

  function selectWorkspace(event: Event) {
    store.select((event.currentTarget as HTMLSelectElement).value);
    capturePostHog("workspace_switched");
  }
</script>

<div class="workspace-switcher">
  <Select
    label="Active workspace"
    aria-label="Active workspace"
    {options}
    value={store.activeId ?? ""}
    onchange={selectWorkspace}
    disabled={store.loading || store.workspaces.length === 0}
  />
</div>

<style>
  .workspace-switcher {
    padding: var(--sp-space-4) var(--sp-space-3) var(--sp-space-2);
  }

  .workspace-switcher :global(select) {
    width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .workspace-switcher :global(select:disabled) {
    cursor: wait;
    opacity: 0.6;
  }
</style>
