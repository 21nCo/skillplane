<script lang="ts">
  import { keyNames } from "./model.js";
  import type { Publishing } from "./publishing.svelte.js";

  let { page }: { page: Publishing } = $props();
  const several = $derived((page.rule?.credentialIds.length ?? 0) > 1);
</script>

{#if page.rule}
  {#if page.keys && page.rule.credentialIds.every( (id) => page.keys?.some((key) => key.id === id) )}
    The {several ? "keys" : "key"}
    <strong>{keyNames(page.rule.credentialIds, page.keys)}</strong>
    {several ? "publish by themselves" : "publishes by itself"} up to
  {:else}
    The workspace rule lets selected access keys publish by themselves up to
  {/if}
  <strong>{page.rule.maxBump}</strong>,
  {#if page.rule.dailyLimit === null}
    with <strong>no daily limit</strong>.
  {:else}
    at most <strong
      >{page.rule.dailyLimit}
      {page.rule.dailyLimit === 1 ? "time" : "times"} a day</strong
    > per skill.
  {/if}
  Everything else waits for a person.
  <span>A skill whose own rule asks for a review still waits for one.</span>
{:else if page.noKeys}
  Nothing publishes by itself. Every change waits for a person.
{:else}
  No workspace rule is set. Each skill’s own rule counts.
{/if}

<style>
  strong {
    color: var(--sp-color-accent-text);
    font-weight: var(--sp-weight-semibold);
  }
</style>
