<script lang="ts">
  import type { Publishing } from "./publishing.svelte.js";

  let { page }: { page: Publishing } = $props();
</script>

{#if page.rule}
  Agents may set a single skill’s rule inside this one. They can never approve a waiting
  change.
{:else if !page.noKeys}
  A workspace rule is one limit that no skill can exceed. Agents can never approve a
  waiting change.
{:else}
  Agents can never approve a waiting change.
{/if}
