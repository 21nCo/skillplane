<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLInputAttributes } from "svelte/elements";

  interface Props extends Omit<HTMLInputAttributes, "type" | "value" | "children"> {
    /** The visible label text. */
    label: string;
    checked?: boolean;
    /** Supplementary content shown after the label text. */
    children?: Snippet;
  }

  let {
    label,
    checked = $bindable(false),
    children,
    class: className,
    ...rest
  }: Props = $props();
</script>

<label class={className}>
  <input {...rest} type="checkbox" bind:checked />
  <span>{label}</span>
  {#if children}{@render children()}{/if}
</label>

<style>
  label {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-space-2);
    color: var(--sp-color-text);
    font-size: var(--sp-font-size-3);
    cursor: pointer;
  }

  label:has(input:disabled) {
    cursor: not-allowed;
    opacity: 0.55;
  }

  input {
    flex: 0 0 auto;
    margin: 0;
    accent-color: var(--sp-color-accent);
  }
</style>
