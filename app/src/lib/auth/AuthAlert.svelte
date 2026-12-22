<script lang="ts">
  import { WarningCircleIcon as WarningCircle } from "phosphor-svelte";

  let {
    id,
    message,
    requestId,
  }: { id: string; message: string; requestId?: string | undefined } = $props();
</script>

<div class="alert" {id} role="alert">
  <WarningCircle size={18} weight="fill" aria-hidden="true" />
  <div>
    <p>{message}</p>
    {#if requestId}
      <small>Reference {requestId}</small>
    {/if}
  </div>
</div>

<style>
  .alert {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 0.65rem;
    border: 1px solid color-mix(in srgb, var(--danger) 35%, var(--border));
    border-radius: 0.55rem;
    padding: 0.75rem;
    background: var(--danger-soft);
    color: var(--danger);
    font-size: 0.78rem;
    line-height: 1.45;
  }

  .alert p {
    margin: 0;
  }

  .alert small {
    display: block;
    margin-top: 0.2rem;
    color: var(--text-tertiary);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.63rem;
  }
</style>
