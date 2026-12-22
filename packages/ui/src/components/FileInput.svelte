<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLInputAttributes } from "svelte/elements";

  interface Props extends Omit<HTMLInputAttributes, "type" | "value" | "children"> {
    /** The visible drop target content; the whole area opens the file picker. */
    children: Snippet;
  }

  let { children, class: className, disabled = false, ...rest }: Props = $props();
</script>

<label class={className} class:disabled>
  {@render children()}
  <input {...rest} type="file" {disabled} />
</label>

<style>
  label {
    position: relative;
    display: grid;
    min-height: 7rem;
    grid-template-columns: auto minmax(0, 1fr);
    gap: var(--sp-space-3);
    align-items: center;
    border: 1px dashed var(--sp-color-border-strong);
    border-radius: var(--sp-radius-lg);
    padding: var(--sp-space-5);
    background: var(--sp-color-surface);
    color: var(--sp-color-text);
    cursor: pointer;
  }

  label:hover:not(.disabled) {
    border-color: var(--sp-color-accent);
    background: var(--sp-color-surface-hover);
  }

  label:has(input:focus-visible) {
    border-color: var(--sp-color-focus);
    box-shadow: 0 0 0 1px var(--sp-color-focus);
  }

  label.disabled {
    cursor: not-allowed;
    opacity: 0.55;
  }

  input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
  }
</style>
