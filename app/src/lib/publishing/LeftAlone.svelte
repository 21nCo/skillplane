<script lang="ts">
  import { Icon } from "@skillplane/ui/icons";
  import type { Publishing } from "./publishing.svelte.js";

  let { page }: { page: Publishing } = $props();
  const one = $derived(page.leftAlone.length === 1);
</script>

{#if page.leftAlone.length || page.failed.length}
  <p class="pub-note" data-tone="warning" role="status">
    <Icon name="ph-warning-duotone" size={16} aria-hidden="true" />
    <span>
      {#if page.lowered.length > 0}
        {page.lowered.join(", ")}
        {page.lowered.length === 1 ? "was" : "were"} lowered.
      {/if}
      {#if page.leftAlone.length}
        <strong>{page.leftAlone.join(", ")}</strong>
        {one ? "was" : "were"} changed by someone else meanwhile and {one
          ? "stays"
          : "stay"}
        as {one ? "it is" : "they are"}. The workspace rule still limits {one
          ? "it"
          : "them"}.
      {/if}
      {#if page.failed.length}Could not lower <strong>{page.failed.join(", ")}</strong
        >.{/if}
    </span>
  </p>
{/if}
