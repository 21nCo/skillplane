<script lang="ts">
  import { Button, Dialog } from "@skillplane/ui";
  import {
    capPolicy,
    joinNames,
    perDay,
    policyRules,
    policyText,
    totalLimit,
  } from "./model.js";
  import LeftAlone from "./LeftAlone.svelte";
  import type { Publishing } from "./publishing.svelte.js";

  let { page }: { page: Publishing } = $props();

  const changesForSkills = $derived(
    page.questionRows.map((row) => {
      const keys = page.keys ?? [];
      const multiple = policyRules(row.policy).length > 1;
      const showKeys =
        multiple || page.raised.some((change) => change.field === "Keys");
      const lowering = page.question === "lower";
      const after = lowering ? row.effectivePolicy : capPolicy(row.policy, page.next);
      const beforeText = policyText(
        lowering ? row.policy : row.effectivePolicy,
        keys,
        showKeys,
      );
      const afterText = policyText(after, keys, showKeys);
      return {
        id: row.skillId,
        name: row.name,
        before:
          multiple && !lowering
            ? `${beforeText}\nPer skill: ${perDay(row.allowedToday)}`
            : beforeText,
        after:
          multiple && !lowering
            ? `${afterText}\nPer skill: ${perDay(totalLimit(after, page.next))}`
            : afterText,
      };
    }),
  );
  const skills = $derived(
    `${String(page.questionRows.length)} ${page.questionRows.length === 1 ? "skill" : "skills"}`,
  );
  const limitOnly = $derived(
    page.raised.length === 1 && page.raised[0]?.field === "Each skill, each day",
  );
  const raiseLabel = $derived(
    !limitOnly
      ? "Allow this"
      : page.next.dailyLimit === null
        ? "Remove the limit"
        : `Raise to ${perDay(page.next.dailyLimit)}`,
  );
  const close = () => page.closeQuestion();
</script>

{#snippet changes(
  label: string,
  rows: readonly { id: string; name: string; before: string; after: string }[],
)}
  <ul aria-label={label}>
    {#each rows as row (row.id)}
      <li>
        <strong>{row.name}</strong>
        <span class="before">{row.before}</span>
        <span class="after">{row.after}</span>
      </li>
    {/each}
  </ul>
{/snippet}

{#snippet feedback()}
  {#if !page.questionReady && page.busy}
    <p role="status">Loading the skills affected by this change…</p>
  {/if}
  {#if page.error}
    <p role="alert">{page.error}</p>
  {/if}
{/snippet}

{#snippet actions()}
  <Button disabled={page.busy} onclick={close}>Cancel</Button>
  {#if page.ruleConflict}
    <Button variant="primary" onclick={() => void page.load()}>Load the new rule</Button
    >
  {:else if !page.questionReady && page.error}
    <Button
      variant="primary"
      onclick={() => {
        if (page.question) void page.ask(page.question);
      }}>Retry</Button
    >
  {/if}
{/snippet}

<Dialog
  bind:open={
    () => page.question === "raise",
    (open) => {
      if (!open) close();
    }
  }
  title={limitOnly
    ? page.next.dailyLimit === null
      ? "Remove the daily limit?"
      : `Raise the limit to ${String(page.next.dailyLimit)} a day per skill?`
    : "Let agents publish more by themselves?"}
>
  <div class="body">
    {@render feedback()}
    {@render changes(
      "What changes",
      page.raised.map((entry) => ({
        id: entry.field,
        name: entry.field,
        before: entry.before,
        after: entry.after,
      })),
    )}
    {#if changesForSkills.length > 0}
      <h3>
        {changesForSkills.length === 1 ? "This skill" : "These skills"} can then publish more
      </h3>
      {@render changes("Skills that can publish more", changesForSkills)}
    {/if}
    {#if page.questionReady}<p>
        {changesForSkills.length > 0
          ? "No other skill gains permission to publish more."
          : "No existing skill gains permission to publish more."}
        No person looks at a change that publishes by itself.
      </p>{/if}
  </div>
  {#snippet footer()}
    {@render actions()}
    {#if page.questionReady && !page.ruleConflict}
      <Button
        variant="primary"
        loading={page.busy}
        disabled={page.busy}
        onclick={() => void page.confirmRule()}>{raiseLabel}</Button
      >
    {/if}
  {/snippet}
</Dialog>

<Dialog
  bind:open={
    () => page.question === "lower",
    (open) => {
      if (!open) close();
    }
  }
  title={page.questionReady
    ? `Lower ${skills} to the workspace rule?`
    : "Lower skills to the workspace rule?"}
>
  <div class="body">
    {@render feedback()}
    {#if page.leftAlone.length && page.failed.length}
      <LeftAlone {page} />
    {/if}
    {#if page.questionReady}
      {@render changes("Skills and their new rule", changesForSkills)}
    {/if}
    <p>
      This rewrites each skill’s own rule and notes it in the audit log. A skill that
      someone changes meanwhile is left alone, and its name is shown afterwards.
    </p>
  </div>
  {#snippet footer()}
    {@render actions()}
    {#if page.questionReady && !page.ruleConflict}
      <Button
        variant="primary"
        loading={page.busy}
        disabled={page.busy || !page.questionRows.length}
        onclick={() => void page.lower()}
      >
        {page.failed.length ? "Retry failed skills" : `Lower ${skills}`}
      </Button>
    {/if}
  {/snippet}
</Dialog>

<Dialog
  bind:open={
    () => page.question === "remove",
    (open) => {
      if (!open) close();
    }
  }
  title="Remove the workspace rule?"
>
  <div class="body">
    {@render feedback()}
    <p>
      Each skill’s own rule counts again, without a limit from the workspace.
      {#if page.questionRows.length > 0}
        {joinNames(page.questionRows.map((row) => row.name))} would then be allowed more than
        now.
      {/if}
    </p>
  </div>
  {#snippet footer()}
    {@render actions()}
    {#if page.questionReady && !page.ruleConflict}
      <Button
        variant="danger"
        loading={page.busy}
        disabled={page.busy}
        onclick={() => void page.confirmRule()}>Remove the rule</Button
      >
    {/if}
  {/snippet}
</Dialog>

<style>
  .body {
    display: grid;
    gap: var(--sp-space-3);
  }

  p {
    margin: 0;
    color: var(--sp-color-text-muted);
    font-size: var(--sp-font-size-3);
    line-height: var(--sp-line-normal);
  }

  h3 {
    margin: 0;
    font-size: var(--sp-font-size-3);
  }

  ul {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 2px var(--sp-space-3);
    padding: var(--sp-space-2) 0;
    border-bottom: 1px solid var(--sp-color-border);
    font-size: var(--sp-font-size-3);
  }

  .before,
  .after {
    white-space: pre-line;
    overflow-wrap: anywhere;
  }

  .before {
    grid-row: 2;
    color: var(--sp-color-text-subtle);
  }

  .before::before {
    content: "Now: ";
  }

  .after::before {
    color: var(--sp-color-text-subtle);
    font-weight: var(--sp-weight-regular);
    content: "New: ";
  }

  .after {
    grid-row: 1 / span 2;
    grid-column: 2;
    align-self: center;
    font-weight: var(--sp-weight-semibold);
  }

  @media (max-width: 47.999rem) {
    li {
      grid-template-columns: minmax(0, 1fr);
    }

    .before,
    .after {
      grid-row: auto;
      grid-column: 1;
    }
  }
</style>
