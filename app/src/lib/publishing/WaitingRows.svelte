<script lang="ts">
  import { Badge, Button } from "@skillplane/ui";
  import { ageText, reasonText, type WaitingChange } from "./model.js";

  let { changes }: { changes: readonly WaitingChange[] } = $props();
</script>

<ul class="pub-rows">
  {#each changes as change (change.reviewId)}
    {@const action = change.canPublish ? "Review" : "Open"}
    <li class="pub-row">
      <div>
        <strong>{change.skill.name}</strong>
        {#if change.proposedBump}<Badge>{change.proposedBump}</Badge>{/if}
        <small>{change.summary}</small>
        <small>{reasonText(change)}</small>
      </div>
      <div class="pub-end">
        <span>Waiting {ageText(change.createdAt)}</span>
        <Button
          size="sm"
          href={change.reviewUrl}
          aria-label={`${action} the change to ${change.skill.name}`}
        >
          {action}
        </Button>
      </div>
    </li>
  {/each}
</ul>
