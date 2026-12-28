<script lang="ts">
  import Icon from "@skillplane/ui/icons/Icon.svelte";
  import { ICON_SIZES } from "../theme.js";
  import Button from "./Button.svelte";

  let {
    title,
    description,
    retry,
    requestId,
    headingLevel = 2,
  }: {
    title: string;
    description: string;
    retry?: () => void;
    requestId?: string;
    headingLevel?: 1 | 2;
  } = $props();
</script>

<section role="alert">
  <Icon name="ph-warning-circle-duotone" class="icon" aria-hidden="true" />
  <div>
    <svelte:element this={headingLevel === 1 ? "h1" : "h2"}>{title}</svelte:element>
    <p>{description}</p>
    {#if requestId}<code>Reference {requestId}</code>{/if}
    {#if retry}
      <div class="action">
        <Button size="sm" variant="secondary" onclick={retry}>
          {#snippet leading()}<Icon name="ph-arrow-clockwise-bold" size={ICON_SIZES.sm} />{/snippet}
          Retry
        </Button>
      </div>
    {/if}
  </div>
</section>

<style>
  section {
    display: flex;
    gap: var(--sp-space-3);
    align-items: flex-start;
    border: 1px solid var(--sp-color-danger);
    border-radius: var(--sp-radius-lg);
    padding: var(--sp-space-4);
    background: var(--sp-color-danger-soft);
  }

  :global(.icon) {
    flex: 0 0 auto;
    color: var(--sp-color-danger);
  }

  h1,
  h2,
  p {
    margin: 0;
  }

  h1,
  h2 {
    font-size: var(--sp-font-size-4);
  }

  p {
    margin-top: var(--sp-space-1);
    color: var(--sp-color-text-muted);
    font-size: var(--sp-font-size-3);
    line-height: var(--sp-line-normal);
  }

  code {
    display: block;
    margin-top: var(--sp-space-2);
    color: var(--sp-color-text-subtle);
    font-family: var(--sp-font-mono);
    font-size: var(--sp-font-size-1);
  }

  .action {
    margin-top: var(--sp-space-3);
  }
</style>
