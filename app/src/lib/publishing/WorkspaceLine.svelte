<script lang="ts">
  import { resolve } from "$app/paths";
  import type { AmendmentPolicy } from "$lib/skills/types.js";
  import {
    higherLimit,
    perDay,
    policyRules,
    policyText,
    totalLimit,
    type AccessKey,
    type WorkspaceLimit,
  } from "./model.js";

  let {
    own,
    effective,
    workspaceRule,
    keys,
  }: {
    own: AmendmentPolicy;
    effective: AmendmentPolicy;
    workspaceRule: WorkspaceLimit | null;
    keys: readonly AccessKey[];
  } = $props();
  const withFrame = $derived(totalLimit(effective, workspaceRule));
  const skillCap = $derived(
    policyRules(own).length > 1 && higherLimit(totalLimit(effective, null), withFrame),
  );
</script>

{#if skillCap || JSON.stringify(own) !== JSON.stringify(effective)}
  <p class="line">
    The workspace rule is stricter. In effect here:
    <strong>{policyText(effective, keys, policyRules(own).length > 1)}</strong>.
    {#if skillCap}
      The skill can publish up to {perDay(withFrame)} in total.
    {/if}
    <a href={resolve("/settings/publishing")}>Publishing</a>
  </p>
{/if}

<style>
  .line {
    margin: 0;
    color: var(--sp-color-text-muted);
    font-size: var(--sp-font-size-3);
    line-height: var(--sp-line-normal);
  }

  strong {
    color: var(--sp-color-text);
    white-space: pre-line;
    overflow-wrap: anywhere;
    font-weight: var(--sp-weight-semibold);
  }

  a {
    color: var(--sp-color-accent-text);
  }
</style>
