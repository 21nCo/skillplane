<script lang="ts">
  import { resolve } from "$app/paths";
  import { Button, EmptyState } from "@skillplane/ui";
  import { Icon } from "@skillplane/ui/icons";
</script>

<EmptyState
  compact
  title="No access key yet"
  description="Only an access key can publish by itself. Create one, then choose here what it may publish."
>
  {#snippet icon()}<Icon name="ph-key-duotone" aria-hidden="true" />{/snippet}
  {#snippet action()}
    <Button href={resolve("/settings/agents")}>Go to agent credentials</Button>
  {/snippet}
</EmptyState>
