<script lang="ts">
  import Agents from "./Agents.svelte";
  import { Badge, Button, Dropdown, Input, Select } from "@skillplane/ui";
  import DayStart from "./DayStart.svelte";
  import LeftAlone from "./LeftAlone.svelte";
  import Locked from "./Locked.svelte";
  import NoKey from "./NoKey.svelte";
  import Questions from "./Questions.svelte";
  import Sentence from "./Sentence.svelte";
  import SkillLink from "./SkillLink.svelte";
  import WaitingRows from "./WaitingRows.svelte";
  import {
    BUMP_OPTIONS,
    NEW_SKILL_OPTIONS,
    newSkillText,
    keyName,
    policyRules,
    policyText,
    ruleText,
    limitReached,
    useText,
  } from "./model.js";
  import { MediaQuery } from "svelte/reactivity";
  import type { SemanticBump } from "$lib/skills/types.js";
  import type { List } from "./publishing.svelte.js";
  import type { Publishing } from "./publishing.svelte.js";

  let { page }: { page: Publishing } = $props();
  /** The step stands far right on a phone, so its menu opens to the left there. */
  const narrow = new MediaQuery("max-width: 47.999rem");
  const keys = $derived(page.keys ?? []);
  const chosen = $derived(
    page.draft.keyIds
      .map((id) => keys.find((key) => key.id === id)?.name ?? "Access key")
      .join(", ") || "Choose a key",
  );
  const revoked = $derived(
    page.draft.keyIds.filter((id) =>
      keys.some((key) => key.id === id && key.revokedAt),
    ),
  );
  const startOptions = $derived(
    page.rule && page.customStart
      ? [
          ...NEW_SKILL_OPTIONS,
          { value: "custom" as const, label: "The current starting rule" },
        ]
      : NEW_SKILL_OPTIONS,
  );
</script>

{#snippet more(list: List, label: string)}
  {#if page.listError?.list === list}
    <p class="plain pub-muted" role="alert">{page.listError.text}</p>
  {/if}
  {#if page[list].nextCursor}
    <div class="plain">
      <Button
        size="sm"
        loading={page.loadingList === list}
        disabled={page.busy || Boolean(page.loadingList) || Boolean(page.question)}
        onclick={() => void page.more(list)}>{label}</Button
      >
    </div>
  {/if}
{/snippet}

<section class="pub-panel rule" aria-label="The rule">
  {#if page.editing && page.canManage}
    <div class="sentence edit">
      <span class="part keys">
        The {page.draft.keyIds.length > 1 ? "keys" : "key"}
        <span class="key-menu">
          <Dropdown
            label={chosen}
            disabled={page.busy}
            items={page.activeKeys.map((key) => ({
              id: key.id,
              label: key.name,
              description: [
                page.draft.keyIds.includes(key.id)
                  ? "Publishes by itself. Choose to stop"
                  : "Waits for a person",
                key.lastUsedAt
                  ? `Last used ${new Date(key.lastUsedAt).toLocaleString()}`
                  : "",
              ]
                .filter(Boolean)
                .join(". "),
            }))}
            onSelect={(item) => page.toggleKey(item.id)}
          />
        </span>
      </span>
      <span class="part"
        >{page.draft.keyIds.length > 1
          ? "publish by themselves"
          : "publishes by itself"} up to
        <span class="glued">
          <Dropdown
            label={page.draft.maxBump}
            disabled={page.busy}
            align={narrow.current ? "end" : "start"}
            selectedId={page.draft.maxBump}
            items={BUMP_OPTIONS.map((option) => ({
              id: option.value,
              label: option.label,
            }))}
            onSelect={(item) => (page.draft.maxBump = item.id as SemanticBump)}
          />,</span
        ></span
      >
      <span class="part"
        >at most
        <span class="number">
          <Input
            label="Times a day per skill"
            disabled={page.busy}
            hideLabel
            type="number"
            min="1"
            max="10000"
            placeholder="any"
            value={page.draft.dailyLimit}
            oninput={(event) => (page.draft.dailyLimit = event.currentTarget.value)}
            error={page.limitError}
          />
        </span>
        times a day per skill.</span
      >
      <span>Everything else waits for a person.</span>
    </div>
    {#if revoked.length}
      <div class="pub-actions">
        <p class="pub-muted">{revoked.map((id) => keyName(id, keys)).join(", ")}</p>
        <Button
          size="sm"
          variant="ghost"
          disabled={page.busy}
          onclick={() =>
            (page.draft.keyIds = page.draft.keyIds.filter(
              (id) => !revoked.includes(id),
            ))}>Remove revoked keys</Button
        >
      </div>
    {/if}
    <div class="new-skill">
      <div class="control">
        <Select
          label="A new skill starts with"
          options={startOptions}
          disabled={page.busy}
          bind:value={page.draft.newSkill}
        />
      </div>
      {#if page.draft.newSkill === "own"}
        <div class="control">
          <Select
            label="Up to"
            disabled={page.busy}
            options={BUMP_OPTIONS}
            bind:value={page.draft.newSkillBump}
          />
        </div>
        <div class="control">
          <Input
            label="Times a day"
            disabled={page.busy}
            max="10000"
            error={page.startingLimitError}
            type="number"
            min="1"
            value={page.draft.newSkillLimit}
            oninput={(event) => (page.draft.newSkillLimit = event.currentTarget.value)}
          />
        </div>
      {/if}
    </div>
    <footer>
      <p class="pub-muted">An empty number means no daily limit. <DayStart /></p>
      <div class="pub-actions">
        <Button disabled={page.busy} onclick={() => page.reset()}>Cancel</Button>
        <Button
          variant="primary"
          loading={page.busy && !page.question}
          disabled={!page.canSave || Boolean(page.question)}
          onclick={() => void page.save()}
        >
          Save rule
        </Button>
      </div>
    </footer>
  {:else}
    <p class="sentence"><Sentence {page} /></p>
    {#if page.rule}
      <p class="pub-muted">
        A new skill starts with: {newSkillText(page.rule, keys)}. <DayStart />
      </p>
    {/if}
    <footer>
      {#if !page.canManage}
        <Locked />
      {:else}
        <p class="pub-muted">
          <Agents {page} />
        </p>
        <div class="pub-actions">
          {#if page.rule}
            <Button
              variant="ghost"
              disabled={page.busy || Boolean(page.loadingList) || page.ruleConflict}
              onclick={() => void page.ask("remove")}>Remove</Button
            >
          {/if}
          {#if page.activeKeys.length}
            <Button
              variant={page.rule ? "secondary" : "primary"}
              disabled={page.busy}
              onclick={() => page.edit()}
              >{page.rule ? "Change the rule" : "Set a workspace rule"}</Button
            >
          {/if}
        </div>
      {/if}
    </footer>
  {/if}
  {#if page.error && !page.question}
    <div class="pub-actions">
      <p class="pub-muted" role="alert">{page.error}</p>
      {#if page.ruleConflict}
        <Button size="sm" disabled={page.busy} onclick={() => void page.load()}
          >Load the new rule</Button
        >
      {/if}
    </div>
  {/if}
  <p class="pub-muted">
    The first version of a new skill is published at once and is outside this rule.
  </p>
</section>

{#if page.noKeys}<NoKey />{/if}

<section class="pub-panel" aria-label="Waiting for a person">
  <div class="pub-panel-head">
    <h2>Waiting for a person <Badge>{page.waiting.total}</Badge></h2>
  </div>
  {#if page.waiting.total > 0}
    <WaitingRows changes={page.waiting.changes} />
    {@render more("waiting", "More waiting changes")}
  {:else}
    <p class="pub-muted plain">
      {!page.noKeys
        ? "Nothing waits. Every change so far was decided."
        : "Nothing waits."}
    </p>
  {/if}
</section>

{#if page.above.total > 0 || page.leftAlone.length || page.failed.length}
  <section class="pub-panel" aria-label="Skills above the rule">
    <div class="pub-panel-head">
      <div>
        <h2>Above the rule <Badge>{page.above.total}</Badge></h2>
        {#if page.above.total > 0}<p class="pub-muted">
            {page.above.total === 1 ? "This skill asks" : "These skills ask"} for more. The
            workspace rule already limits {page.above.total === 1 ? "it" : "them"}.
          </p>{/if}
      </div>
      {#if page.canManage && page.above.total > 0}
        <Button
          disabled={page.busy ||
            page.editing ||
            Boolean(page.loadingList) ||
            page.ruleConflict}
          onclick={() => void page.ask("lower")}
        >
          Lower {page.above.total === 1 ? "it" : `all ${String(page.above.total)}`}
        </Button>
      {/if}
    </div>
    {#if page.leftAlone.length || page.failed.length}<div class="plain note">
        <LeftAlone {page} />
      </div>{/if}
    <ul class="pub-rows">
      {#each page.above.skills as row (row.skillId)}
        {@const written = policyRules(row.policy)}
        <li class="pub-row pair">
          <strong><SkillLink slug={row.slug} name={row.name} /></strong>
          {#if written.length > 1}
            <ul class="policy-pairs">
              {#each written as entry, index (index)}
                {@const inEffect = row.rules.find((rule) => rule.index === index)}
                <li class="pair">
                  <small>{keyName(entry.credentialId, keys)}</small>
                  <span><small>Its own rule</small>{ruleText(entry)}</span>
                  <span
                    ><small>In effect</small><strong
                      >{inEffect
                        ? ruleText({
                            maxBump: inEffect.maxBump,
                            dailyLimit: inEffect.allowed,
                          })
                        : "Every change waits"}</strong
                    ></span
                  >
                </li>
              {/each}
            </ul>
          {:else}
            <span><small>Its own rule</small>{policyText(row.policy, keys)}</span>
            <span
              ><small>In effect</small><strong
                >{policyText(row.effectivePolicy, keys)}</strong
              ></span
            >
          {/if}
        </li>
      {/each}
    </ul>
    {@render more("above", "More skills above the rule")}
  </section>
{/if}

{#if page.refreshError}
  <p class="pub-muted" role="alert">{page.refreshError}</p>
  <Button
    size="sm"
    disabled={page.busy || Boolean(page.loadingList)}
    onclick={() => void page.refreshSkills()}
  >
    Refresh skill lists
  </Button>
{/if}

{#if !page.noKeys || page.use.total > 0}
  <section class="pub-panel" aria-label="Published today">
    <div class="pub-panel-head">
      <h2>Published today <Badge>{page.use.total}</Badge></h2>
    </div>
    <ul class="pub-rows">
      {#each page.use.skills as row (row.skillId)}
        {@const reached = limitReached(row.usedToday, row.allowedToday)}
        <li class="pub-row">
          <div>
            <strong><SkillLink slug={row.slug} name={row.name} /></strong>
            {#if reached}<Badge tone="warning">Limit reached</Badge>{/if}
          </div>
          <div class="pub-end">
            <span class:full={reached}>{useText(row.usedToday, row.allowedToday)}</span>
            {#if policyRules(row.policy).length > 1}
              <ul class="key-uses">
                {#each policyRules(row.policy) as entry, index (index)}
                  {@const usage = row.rules.find((rule) => rule.index === index)}
                  <li>
                    {keyName(entry.credentialId, keys)} ·
                    {usage ? useText(usage.used, usage.allowed) : "Every change waits"}
                    {#if usage && limitReached(usage.used, usage.allowed)}
                      <Badge tone="warning">Limit reached</Badge>
                    {/if}
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
    {@render more("use", "More skills")}
  </section>
{/if}

<Questions {page} />

<style>
  .rule {
    display: grid;
    gap: var(--sp-space-4);
    padding: var(--sp-space-5);
    background: var(--sp-color-surface-raised);
  }

  .sentence {
    max-width: 46rem;
    font-size: var(--sp-font-size-6);
    line-height: var(--sp-line-normal);
    text-wrap: pretty;
  }

  .sentence.edit {
    display: flex;
    max-width: none;
    flex-wrap: wrap;
    gap: var(--sp-space-2);
    align-items: baseline;
    font-size: var(--sp-font-size-5);
  }

  .part {
    display: inline-flex;
    flex-wrap: wrap;
    gap: var(--sp-space-2);
    align-items: baseline;
  }

  .sentence,
  .pair,
  .key-uses {
    overflow-wrap: anywhere;
  }

  .key-uses,
  .policy-pairs {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .keys,
  .key-menu {
    min-width: 0;
    max-width: 100%;
  }

  .key-menu :global(button[aria-haspopup="menu"]) {
    max-width: min(19rem, calc(100vw - 8rem));
    height: auto;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .key-menu :global(button[aria-haspopup="menu"] .label) {
    white-space: normal;
  }

  .key-menu :global([role="menu"]) {
    max-width: min(20rem, calc(100vw - 8rem));
    max-height: min(22rem, 50vh);
    overflow-y: auto;
  }

  .policy-pairs {
    grid-column: 2 / -1;
  }

  .policy-pairs li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--sp-space-2) var(--sp-space-3);
  }

  .policy-pairs li + li {
    margin-top: var(--sp-space-3);
  }

  .policy-pairs li > small {
    grid-column: 1 / -1;
  }

  .pair span {
    white-space: pre-line;
  }

  .glued {
    display: inline-flex;
    align-items: center;
  }

  .number {
    width: 5.5rem;
  }

  .new-skill {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-space-3);
  }

  footer {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-space-3);
    align-items: center;
    justify-content: space-between;
    padding-top: var(--sp-space-4);
    border-top: 1px solid var(--sp-color-border);
  }

  .plain {
    padding: var(--sp-space-4);
  }

  .note {
    border-bottom: 1px solid var(--sp-color-border);
  }

  .pair {
    grid-template-columns: minmax(0, 1fr) minmax(0, 14rem) minmax(0, 14rem);
  }

  .pair span strong {
    display: block;
  }

  .full {
    color: var(--sp-color-text);
    font-weight: var(--sp-weight-semibold);
  }

  @media (max-width: 47.999rem) {
    .sentence {
      font-size: var(--sp-font-size-5);
    }

    .pair {
      grid-template-columns: minmax(0, 1fr);
    }

    .policy-pairs {
      grid-column: 1 / -1;
    }

    .policy-pairs li {
      grid-template-columns: minmax(0, 1fr);
    }

    .pair > strong {
      grid-column: 1 / -1;
    }
  }
</style>
