<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLButtonAttributes } from "svelte/elements";

  type Variant = "card" | "row";

  interface Props extends Omit<HTMLButtonAttributes, "children"> {
    /** The title and description lines. */
    children: Snippet;
    leading?: Snippet;
    trailing?: Snippet;
    /** Marks the option as the current choice. */
    selected?: boolean;
    /** `card` is a bordered choice tile; `row` is a borderless list entry. */
    variant?: Variant;
  }

  let {
    children,
    leading,
    trailing,
    selected = false,
    variant = "card",
    type = "button",
    ...rest
  }: Props = $props();
</script>

<button {...rest} {type} aria-pressed={selected} data-variant={variant}>
  {#if leading}<span class="leading" aria-hidden="true">{@render leading()}</span>{/if}
  <span class="content">{@render children()}</span>
  {#if trailing}<span class="trailing">{@render trailing()}</span>{/if}
</button>

<style>
  button {
    display: grid;
    min-width: 0;
    grid-auto-flow: column;
    grid-template-columns: auto minmax(0, 1fr) auto;
    gap: var(--sp-space-3);
    align-items: start;
    border: 1px solid var(--sp-color-border);
    border-radius: var(--sp-radius-md);
    padding: var(--sp-space-3);
    background: var(--sp-color-surface-raised);
    color: var(--sp-color-text);
    cursor: pointer;
    font: inherit;
    text-align: left;
  }

  button[data-variant="row"] {
    gap: var(--sp-space-2);
    align-items: center;
    border-color: transparent;
    padding: var(--sp-space-2);
    background: transparent;
    color: var(--sp-color-text-muted);
  }

  button[data-variant="card"][aria-pressed="true"] {
    border-color: var(--sp-color-accent);
    box-shadow: 0 0 0 1px var(--sp-color-accent);
  }

  button[data-variant="row"]:hover:not(:disabled),
  button[data-variant="row"][aria-pressed="true"] {
    background: var(--sp-color-surface-hover);
    color: var(--sp-color-text);
  }

  button:disabled {
    cursor: not-allowed;
  }

  .leading {
    display: inline-grid;
    place-items: center;
    color: var(--sp-color-accent-text);
  }

  button[data-variant="card"] .leading :global(svg) {
    width: var(--sp-icon-xl);
    height: var(--sp-icon-xl);
  }

  button[data-variant="row"] .leading {
    color: inherit;
  }

  .content {
    min-width: 0;
  }
</style>
