<script lang="ts">
  import { ErrorState, Skeleton, Toast } from "@skillplane/ui";
  import type { Snippet } from "svelte";
  import type { Publishing } from "./publishing.svelte.js";
  import "./publishing.css";

  let { page, children }: { page: Publishing | null; children: Snippet } = $props();
</script>

<main class="pub-page">
  <header>
    <p class="eyebrow">Workspace settings</p>
    <h1>Publishing</h1>
    <p class="pub-muted lead">What agents may publish without a person.</p>
  </header>

  {#if !page || page.status === "loading"}
    <div class="loading" aria-label="Loading the publishing rule" aria-busy="true">
      <Skeleton height="7rem" />
      <Skeleton height="10rem" />
      <Skeleton height="14rem" />
    </div>
  {:else if page.status === "failed"}
    <ErrorState
      title="The publishing rule could not be loaded"
      description="Nothing was changed; the rule still counts. Check your connection and retry."
      retry={() => void page?.load()}
    />
  {:else}
    {@render children()}
  {/if}
</main>

{#if page?.notice}
  {@const shown = page}
  <div class="pub-toast" aria-live="polite">
    <Toast
      {...page.notice}
      onDismiss={() => {
        shown.notice = null;
      }}
    />
  </div>
{/if}

<style>
  .eyebrow {
    margin-bottom: var(--sp-space-2);
    color: var(--sp-color-text-subtle);
    font-size: var(--sp-font-size-1);
    font-weight: var(--sp-weight-bold);
    letter-spacing: 0.075em;
    text-transform: uppercase;
  }

  h1 {
    font-size: clamp(1.65rem, 4vw, 2.15rem);
    font-weight: 640;
    letter-spacing: -0.035em;
  }

  .lead {
    margin-top: var(--sp-space-2);
  }

  .loading {
    display: grid;
    gap: var(--sp-space-4);
  }
</style>
