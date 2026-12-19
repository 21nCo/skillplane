<script lang="ts">
  import { apiRequest } from "$lib/api/client.js";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { Button, Input, Select, EmptyState } from "@skillplane/ui";
  import KindBadge from "$lib/skills/KindBadge.svelte";
  import { useWorkspaceStore } from "$lib/workspaces/store.svelte.js";
  import {
    sourceRequest,
    type Source,
    type SourceDetail,
    type Run,
  } from "$lib/sources/api.js";
  import {
    listAllGitHubRepositories,
    listGitHubInstallations,
    type GitHubInstallation,
    type GitHubRepository,
  } from "$lib/github/api.js";
  const store = useWorkspaceStore();
  const workspace = $derived(
    store.workspaces.find((w) => w.slug === page.params.workspaceSlug) ?? null,
  );
  const canManage = $derived(
    workspace?.role === "owner" || workspace?.role === "admin",
  );
  let sources = $state<Source[]>([]),
    selected = $state<SourceDetail | null>(null),
    preview = $state<Run | null>(null),
    cursor = $state<string | null>(null),
    loaded = $state("");
  let loadingInitialSources = $state(false);
  let hasLoadedSources = $state(false);
  let repositoryUrl = $state(""),
    ref = $state("HEAD"),
    refPolicy = $state("track"),
    path = $state(""),
    singlePath = $state(false),
    busy = $state(false),
    error = $state("");
  let bindPath = $state(""),
    bindSkillId = $state("");
  // Private repositories come from the workspace's active GitHub App
  // installations; "" reads a public repository anonymously.
  let installations = $state<GitHubInstallation[]>([]),
    installationId = $state(""),
    repositories = $state<GitHubRepository[]>([]),
    repositoryChoice = $state(""),
    repositoryError = $state(""),
    repositoriesTruncated = $state(false);
  // The URL the repository picker filled in, cleared with the pick unless edited.
  let pickedUrl: string | null = null,
    picks = 0;
  let available = $state<{ id: string; name: string; slug: string }[]>([]),
    bindQuery = $state("");
  // Each workspace keeps one creation key until the page has selected the source
  // that key created, or the user starts a new source. Any re-submission before
  // then (ambiguous response, failed refresh, navigation) replays the create.
  const creationKeys: Record<string, ReturnType<typeof crypto.randomUUID> | undefined> =
    {};
  function creationKey(id: string) {
    return (creationKeys[id] ??= crypto.randomUUID());
  }
  // Every workspace visit starts a new generation, so requests from an earlier
  // visit to the same workspace cannot update or unlock the current one.
  let generation = 0;
  function current(id: string, g: number) {
    return workspace?.id === id && generation === g;
  }
  async function load(more = false) {
    if (!workspace) return;
    const id = workspace.id,
      g = generation;
    const r = await sourceRequest<{ sources: Source[]; nextCursor: string | null }>(
      id,
      more && cursor ? `?cursor=${encodeURIComponent(cursor)}` : "",
    );
    if (!current(id, g)) return;
    sources = more ? [...sources, ...r.sources] : r.sources;
    cursor = r.nextCursor;
    hasLoadedSources = true;
  }
  function form() {
    return { repositoryUrl, ref, refPolicy, singlePath, path, bindPath };
  }
  // The selected source and form values when the running request began. A draft
  // belongs to the source it was typed for: a refresh of that same source keeps
  // editable fields changed since the request began, while selecting another
  // source or the source a create made adopts every persisted value. Scope
  // fields are read-only once selected, so they always show the persisted scope.
  let started: { source: string | null; fields: ReturnType<typeof form> } | null = null;
  async function detail(source: Source) {
    if (!workspace) return;
    const id = workspace.id,
      g = generation;
    const r = await sourceRequest<SourceDetail>(
      id,
      `/${encodeURIComponent(source.id)}`,
    );
    if (!current(id, g)) return;
    const now = form(),
      draft = started?.source === r.source.id ? started.fields : null,
      adopt = (field: "ref" | "refPolicy" | "bindPath") =>
        !draft || draft[field] === now[field];
    selected = r;
    preview = null;
    repositoryUrl = r.source.repositoryUrl;
    singlePath = r.source.path !== null;
    path = r.source.path ?? "";
    if (adopt("ref")) ref = r.source.ref;
    if (adopt("refPolicy")) refPolicy = r.source.refPolicy;
    if (adopt("bindPath")) bindPath = r.source.path ?? "";
    bindSkillId = "";
    if (canManage) await findSkills();
  }
  async function run(action: () => Promise<void>) {
    if (busy || !workspace) return;
    const id = workspace.id,
      g = generation;
    busy = true;
    error = "";
    started = { source: selected?.source.id ?? null, fields: form() };
    try {
      await action();
    } catch (e) {
      if (current(id, g)) error = e instanceof Error ? e.message : "The request failed";
    } finally {
      if (current(id, g)) {
        busy = false;
        started = null;
      }
    }
  }
  function config() {
    return {
      repositoryUrl,
      ref,
      refPolicy,
      path: singlePath ? path : null,
      ...(installationId && !selected
        ? { installationId: Number(installationId) }
        : {}),
    };
  }
  async function loadInstallations(id: string, g: number) {
    try {
      const r = await listGitHubInstallations(id);
      if (current(id, g))
        installations = r.installations.filter((i) => i.status === "active");
    } catch {
      if (current(id, g)) installations = [];
    }
  }
  async function chooseInstallation(value: string) {
    installationId = value;
    repositories = [];
    repositoryChoice = "";
    repositoryError = "";
    repositoriesTruncated = false;
    if (pickedUrl !== null && repositoryUrl === pickedUrl) repositoryUrl = "";
    pickedUrl = null;
    const p = ++picks;
    if (!workspace || !value) return;
    const id = workspace.id,
      g = generation;
    try {
      const r = await listAllGitHubRepositories(id, Number(value));
      if (current(id, g) && p === picks) {
        repositories = r.repositories;
        repositoriesTruncated = r.truncated;
      }
    } catch (e) {
      if (current(id, g) && p === picks)
        repositoryError =
          e instanceof Error ? e.message : "Repositories could not be loaded";
    }
  }
  function chooseRepository(fullName: string) {
    repositoryChoice = fullName;
    pickedUrl = null;
    const repository = repositories.find((r) => r.fullName === fullName);
    if (!repository) return;
    // The branch stays as entered; HEAD follows the repository's default branch.
    repositoryUrl = pickedUrl = repository.url;
  }
  async function save(
    archived = Boolean(selected?.source.archivedAt),
    lifecycleOnly = false,
  ) {
    if (!workspace) return;
    const id = workspace.id,
      g = generation,
      key = selected ? undefined : creationKey(id);
    const r = await sourceRequest<{ source: Source }>(
      id,
      selected ? `/${encodeURIComponent(selected.source.id)}` : "",
      selected ? "PATCH" : "POST",
      {
        ...(lifecycleOnly && selected
          ? {
              repositoryUrl: selected.source.repositoryUrl,
              ref: selected.source.ref,
              refPolicy: selected.source.refPolicy,
              path: selected.source.path,
            }
          : config()),
        ...(selected ? { archived, expectedRevision: selected.source.revision } : {}),
      },
      key,
    );
    if (!current(id, g)) return;
    await load();
    await detail(r.source);
    // Retire only the key this create sent, and only once its source is selected.
    if (
      key &&
      creationKeys[id] === key &&
      current(id, g) &&
      selectedSource(r.source.id)
    )
      creationKeys[id] = undefined;
  }
  function selectedSource(id: string) {
    return selected?.source.id === id;
  }
  async function previewSource() {
    if (!workspace || !selected) return;
    const w = workspace.id,
      g = generation,
      s = selected.source.id;
    try {
      const r = await sourceRequest<Run>(
        w,
        `/${encodeURIComponent(s)}/preview`,
        "POST",
      );
      if (current(w, g) && selectedSource(s)) preview = r;
    } finally {
      void sourceRequest<SourceDetail>(w, `/${encodeURIComponent(s)}`)
        .then((r) => {
          if (current(w, g) && selected && selectedSource(s))
            selected = {
              ...selected,
              source: { ...selected.source, authStatus: r.source.authStatus },
            };
        })
        .catch(() => undefined);
    }
  }
  async function apply() {
    if (!workspace || !selected || !preview) return;
    const w = workspace.id,
      g = generation,
      s = selected.source.id;
    const result = await sourceRequest<Run>(
      w,
      `/${encodeURIComponent(s)}/apply`,
      "POST",
      { runId: preview.id },
    );
    if (!current(w, g)) return;
    const source = selected.source;
    await load();
    await detail(source);
    preview = result;
  }
  async function findSkills() {
    if (!workspace) return;
    const id = workspace.id,
      g = generation;
    const result = await apiRequest<{
      skills: { id: string; name: string; slug: string }[];
    }>(
      `/api/v1/workspaces/${encodeURIComponent(id)}/skills?q=${encodeURIComponent(bindQuery)}&kind=skill&limit=100`,
    );
    if (current(id, g)) available = result.skills;
  }
  async function disconnect(path: string) {
    if (!workspace || !selected) return;
    const w = workspace.id,
      g = generation,
      s = selected.source;
    await sourceRequest(w, `/${encodeURIComponent(s.id)}/bindings`, "DELETE", { path });
    if (current(w, g)) await detail(s);
  }
  async function bind() {
    if (!workspace || !selected) return;
    const w = workspace.id,
      g = generation,
      s = selected.source;
    await sourceRequest(w, `/${encodeURIComponent(s.id)}/bindings`, "POST", {
      path: bindPath,
      skillId: bindSkillId,
    });
    if (current(w, g)) await detail(s);
  }
  $effect(() => {
    const id = workspace?.id ?? "";
    if (loaded !== id) {
      loaded = id;
      generation += 1;
      sources = [];
      hasLoadedSources = false;
      loadingInitialSources = Boolean(id);
      selected = null;
      preview = null;
      error = "";
      // Share the action lock so a refresh cannot race the initial list request.
      busy = Boolean(id);
      started = null;
      cursor = null;
      bindQuery = "";
      repositoryUrl = "";
      ref = "HEAD";
      refPolicy = "track";
      path = "";
      singlePath = false;
      bindPath = "";
      bindSkillId = "";
      available = [];
      installations = [];
      installationId = "";
      repositories = [];
      repositoryChoice = "";
      repositoryError = "";
      repositoriesTruncated = false;
      pickedUrl = null;
      if (!id) return;
      const g = generation;
      if (canManage) void loadInstallations(id, g);
      void load()
        .catch((e: unknown) => {
          if (current(id, g))
            error = e instanceof Error ? e.message : "Sources could not be loaded";
        })
        .finally(() => {
          if (current(id, g)) {
            loadingInitialSources = false;
            busy = false;
          }
        });
    }
  });
</script>

<svelte:head><title>Git sources · {workspace?.name ?? "Skillplane"}</title></svelte:head
>
<!-- eslint-disable svelte/no-navigation-without-resolve -- dynamic external GitHub links; internal links use resolve -->
<main class="sources-page">
  <h1>Git sources</h1>
  <p>
    Connect public GitHub repositories, or private ones through a connected GitHub App
    installation, to import one skill directory or every discovered skill. Preview the
    commit before applying changes.
  </p>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if canManage}<Button
      variant="secondary"
      disabled={busy}
      onclick={() => {
        selected = null;
        preview = null;
        repositoryUrl = "";
        ref = "HEAD";
        refPolicy = "track";
        path = "";
        singlePath = false;
        void chooseInstallation("");
        if (workspace) creationKeys[workspace.id] = undefined;
      }}>New source</Button
    >{/if}
  <nav aria-label="Git sources">
    {#each sources as source (source.id)}<Button
        variant="secondary"
        disabled={busy}
        onclick={() => void run(() => detail(source))}
        >{source.repositoryUrl.replace("https://github.com/", "")}
        {source.path ?? "(all skills)"}{source.archivedAt ? " · archived" : ""}</Button
      >{/each}
  </nav>
  {#if cursor}<Button disabled={busy} onclick={() => void run(() => load(true))}
      >Load more sources</Button
    >{/if}
  {#if !workspace && !store.loading}
    <p role="alert">{store.error ?? "This workspace is unavailable."}</p>
  {:else if !workspace || loadingInitialSources}
    <p role="status">Loading Git sources…</p>
  {:else if hasLoadedSources && !sources.length}<EmptyState
      title="No Git sources"
      description="Add a public repository containing SKILL.md files."
    />{/if}
  {#if canManage}<form
      onsubmit={(e) => {
        e.preventDefault();
        void run(() => save());
      }}
    >
      <h2>{selected ? "Source settings" : "Add source"}</h2>
      {#if !selected && installations.length}<Select
          label="Repository access"
          value={installationId}
          onchange={(e: Event) =>
            void chooseInstallation((e.currentTarget as HTMLSelectElement).value)}
          options={[
            { value: "", label: "Public repository" },
            ...installations.map((i) => ({
              value: String(i.installationId),
              label: `GitHub App · ${i.accountLogin}`,
            })),
          ]}
        />{/if}
      {#if !selected && installationId}<Select
          label="Repository"
          value={repositoryChoice}
          placeholder="Choose a repository"
          onchange={(e: Event) =>
            chooseRepository((e.currentTarget as HTMLSelectElement).value)}
          options={repositories.map((r) => ({
            value: r.fullName,
            label: `${r.fullName}${r.private ? " (private)" : ""}`,
          }))}
        />{#if repositoryError}<p role="alert">
            {repositoryError}
          </p>{/if}{#if repositoriesTruncated}<p>
            Not every repository is listed; enter the URL of one that is missing below.
          </p>{/if}{/if}
      <Input
        label="Repository URL"
        bind:value={repositoryUrl}
        oninput={() => chooseRepository("")}
        placeholder="https://github.com/owner/repository"
        required
        readonly={Boolean(selected)}
      />
      <Select
        label="Ref policy"
        bind:value={refPolicy}
        options={[
          { value: "track", label: "Track a branch or tag (manual sync)" },
          { value: "pin", label: "Pin an immutable commit" },
        ]}
      />
      <Input label="Branch, tag, or commit" bind:value={ref} required />
      <label
        ><input
          type="checkbox"
          bind:checked={singlePath}
          disabled={Boolean(selected)}
        /> Import a single skill path</label
      >
      {#if singlePath}<Input
          label="SKILL.md path or skill directory"
          bind:value={path}
          readonly={Boolean(selected)}
          placeholder="skills/review/SKILL.md (empty for repository root)"
        />{/if}
      <Button type="submit" disabled={busy}>Save source</Button>
      {#if selected}<Button
          variant="secondary"
          disabled={busy}
          onclick={() => void run(() => save(!selected?.source.archivedAt, true))}
          >{selected.source.archivedAt ? "Restore source" : "Archive source"}</Button
        >{/if}
    </form>{/if}
  {#if selected}
    <section>
      <h2>Source detail</h2>
      <p>
        <a href={selected.source.repositoryUrl} target="_blank" rel="noreferrer"
          >{selected.source.repositoryUrl}</a
        >
        · {selected.source.refPolicy} · {selected.source.ref}
        {#if selected.source.installationId}· private via GitHub App{/if}
      </p>
      {#if selected.source.authStatus === "auth_failed"}<p role="alert">
          GitHub App access to this repository was revoked (auth_failed). Reconnect the
          installation in GitHub settings, then preview again.
        </p>{/if}
      {#if canManage && !selected.source.archivedAt}<Button
          disabled={busy}
          onclick={() => void run(previewSource)}>Preview sync</Button
        >{/if}
      <h3>Bound skills</h3>
      <ul>
        {#each selected.bindings as binding (binding.id)}<li>
            <a
              href={resolve("/(app)/[workspaceSlug]/skills/[skillSlug]", {
                workspaceSlug: workspace?.slug ?? "",
                skillSlug: binding.slug,
              })}>{binding.name}</a
            ><KindBadge kind="skill" />
            · <code>{binding.path || "/"}</code> · {binding.status}{#if canManage && !binding.disconnectedAt}<Button
                variant="ghost"
                disabled={busy}
                aria-label={`Disconnect binding ${binding.name} at ${binding.path || "/"}`}
                onclick={() => void run(() => disconnect(binding.path))}
                >Disconnect binding</Button
              >{/if}{#if binding.lastCommitSha}<a
                href={`${selected.source.repositoryUrl}/commit/${binding.lastCommitSha}`}
                target="_blank"
                rel="noreferrer">{binding.lastCommitSha.slice(0, 12)}</a
              >{/if}
          </li>{/each}
      </ul>
      {#if canManage && !selected.source.archivedAt}<details>
          <summary>Bind an existing workspace skill</summary>
          <p>
            Manual skills are linked only through this explicit action. Choose a
            workspace skill and its source directory.
          </p>
          <form
            onsubmit={(e) => {
              e.preventDefault();
              void run(bind);
            }}
          >
            <Input label="Source path" bind:value={bindPath} /><Input
              label="Find existing skills"
              bind:value={bindQuery}
            /><Button
              variant="secondary"
              type="button"
              disabled={busy}
              onclick={() => void run(findSkills)}>Find skills</Button
            ><Select
              label="Existing workspace skill"
              bind:value={bindSkillId}
              options={[
                { value: "", label: "Choose a skill" },
                ...available.map((s) => ({
                  value: s.id,
                  label: `${s.name} (${s.slug})`,
                })),
              ]}
            /><Button type="submit" disabled={busy || !bindSkillId}>Bind skill</Button>
          </form>
        </details>{/if}
      <h3>Recent syncs</h3>
      <ul>
        {#each selected.runs as item (item.id)}<li>
            {item.createdAt} · {item.status} ·
            <a
              href={`${selected.source.repositoryUrl}/commit/${item.commitSha}`}
              target="_blank"
              rel="noreferrer">{item.commitSha.slice(0, 12)}</a
            ><Button
              variant="ghost"
              disabled={busy}
              aria-label={`View preview and results for ${item.commitSha.slice(0, 12)} at ${item.createdAt}`}
              onclick={() => (preview = item)}>View preview and results</Button
            >
          </li>{/each}
      </ul>
    </section>{/if}
  {#if preview && selected}<section aria-label="Sync preview">
      <h2>Sync preview</h2>
      {#if preview.failureMessage}<p role="status">{preview.failureMessage}</p>{/if}
      <p>
        Commit <a
          href={`${selected.source.repositoryUrl}/commit/${preview.commitSha}`}
          target="_blank"
          rel="noreferrer">{preview.commitSha}</a
        >
      </p>
      <p>
        New skills are private. Existing skill changes become candidates for review.
        Missing or renamed paths preserve existing skills.
      </p>
      <table>
        <thead
          ><tr><th>Path</th><th>Skill</th><th>Action</th><th>Details</th></tr></thead
        ><tbody
          >{#each preview.plan as item (item.path)}<tr
              ><td><code>{item.path || "/"}</code></td><td
                >{#if item.slug}{item.slug} <KindBadge kind="skill" />{:else}Invalid
                  skill{/if}</td
              ><td>{item.action}</td><td>{item.message ?? ""}</td></tr
            >{/each}</tbody
        >
      </table>
      {#if canManage && !selected.source.archivedAt && preview.status !== "complete"}<Button
          disabled={busy || !preview.plan.length}
          onclick={() => void run(apply)}
          >{preview.status === "partial"
            ? "Retry failed imports"
            : "Apply this preview"}</Button
        >{/if}
      {#if preview.results.length}<h3>Sync results</h3>
        <ul>
          {#each preview.results as result (result.path)}<li>
              {result.path || "/"} · {result.status}
              {result.message ?? ""}
            </li>{/each}
        </ul>{/if}
    </section>{/if}
</main>

<!-- eslint-enable svelte/no-navigation-without-resolve -->

<style>
  .sources-page {
    display: grid;
    gap: 1rem;
    max-width: 70rem;
    padding: 2rem;
  }
  form,
  section {
    display: grid;
    gap: 1rem;
  }
  nav {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  table {
    width: 100%;
    text-align: left;
    border-collapse: collapse;
  }
  td,
  th {
    padding: 0.75rem;
    border-bottom: 1px solid var(--sp-color-border);
  }
  li {
    margin: 0.5rem 0;
    overflow-wrap: anywhere;
  }
  @media (max-width: 640px) {
    .sources-page {
      padding: 1rem;
    }
    table {
      display: block;
      overflow: auto;
    }
  }
</style>
