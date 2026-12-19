<script lang="ts">
  import { apiRequest } from "$lib/api/client.js";
  let {
    workspaceId,
    skillId,
    versionId,
    headingLevel,
  }: {
    workspaceId: string;
    skillId: string;
    versionId: string;
    headingLevel: 2 | 3;
  } = $props();
  interface Provenance {
    repositoryUrl: string;
    commitSha: string;
    skillPath: string;
    bundleDigest: string;
    importedAt: string;
  }
  let provenance = $state<Provenance | null>(null),
    error = $state("");
  let generation = 0;
  $effect(() => {
    const w = workspaceId,
      s = skillId,
      v = versionId,
      request = ++generation;
    provenance = null;
    error = "";
    void apiRequest<{ provenance: Provenance | null }>(
      `/api/v1/workspaces/${encodeURIComponent(w)}/skills/${encodeURIComponent(s)}/versions/${encodeURIComponent(v)}/source`,
    )
      .then((r) => {
        if (request === generation) provenance = r.provenance;
      })
      .catch(() => {
        if (request === generation) error = "Source provenance could not be loaded";
      });
    return () => {
      generation++;
    };
  });
</script>

{#if provenance}
  <section aria-label="Git provenance">
    <svelte:element this={headingLevel === 2 ? "h2" : "h3"} class="source-heading"
      >Git source</svelte:element
    >
    <!-- eslint-disable svelte/no-navigation-without-resolve -- validated external GitHub commit URL -->
    <a
      href={`${provenance.repositoryUrl}/commit/${provenance.commitSha}`}
      target="_blank"
      rel="noreferrer"
      >{provenance.repositoryUrl} · {provenance.commitSha.slice(0, 12)}</a
    >
    <!-- eslint-enable svelte/no-navigation-without-resolve -->
    <p>Path: <code>{provenance.skillPath || "/"}</code></p>
    <p>Imported: {provenance.importedAt}</p>
    <p>Bundle: <code>{provenance.bundleDigest}</code></p>
  </section>
{:else if error}
  <p role="status">{error}</p>
{/if}

<style>
  section {
    border: 1px solid var(--sp-color-border);
    border-radius: var(--sp-radius-lg);
    padding: var(--sp-space-4);
    background: var(--sp-color-surface);
    overflow-wrap: anywhere;
  }

  .source-heading {
    margin: 0 0 var(--sp-space-2);
    font-size: var(--sp-font-size-5);
  }
</style>
