<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://cdn.21n.org/skillplane/social/v1/github/banner-dark.png">
  <img src="https://cdn.21n.org/skillplane/social/v1/github/banner-light.png" alt="Skillplane: Skills that self-improve" width="100%">
</picture>

# Skillplane

Skillplane is a management and delivery platform for versioned AI-agent skills.
Agents can search and retrieve skills, propose audited amendments, and maintain
versioned knowledge and notes for each skill context through MCP.

## Offline client and native agent skills

Install the published CLI with `npm install --global skillplane`, then run
`skillplane init Personal --target codex` (or `claude`) in a project. To build
and install the client from this checkout instead, use `pnpm client:install`.
Local workspaces need no cloud account or local server. See
[local-first workspaces](docs/local-first-workspaces.md) for profiles, mounts,
resilient projections, exact-base amendments, recovery, and observed usage
reporting.

```sh
skillplane fetch example ./example --version 1.2.0
```

`fetch` looks up the skill in the project's primary workspace. Use `--workspace`
with a configured workspace ID, mount name, or cloud profile alias to choose
another workspace. Cloud workspaces accept browser sign-in or an access key.
The destination must be missing or empty. Fetch verifies the size and SHA-256
of each downloaded file and prints the contents of `.skillplane-fetch.json` as
one JSON line. Progress goes to stderr.

Omit `--version` for the current published version, or provide a version number
or ID. Use `--digest sha256:…` to require an exact bundle digest. `--path FILE`
fetches a single file and `--manifest-only` writes just the note. Both mark the
note with `partial: true` and list the checksums for the whole version.
`--timeout SECONDS` sets one deadline for the fetch and defaults to 120 seconds.
Exit codes are 3 for signed out, 4 for not found, 5 for network failure, 6 for
a checksum or size mismatch, 7 for timeout, and 1 for other failures.

```sh
skillplane amend ./example --summary "Clarify setup" --why "The first step was ambiguous" --dry-run
skillplane amend ./example --summary "Clarify setup" --why "The first step was ambiguous"
```

Amend a fully fetched skill in the project's primary cloud workspace using an
access key with `skills:read` and `skills:amend`. Add the key with `skillplane profile add`.
The CLI compares the folder with its fetch note and submits additions,
replacements, and deletions. Use `--evidence TEXT`, `--checked TEXT`,
`--step patch|minor|major`, `--agent NAME`, and `--model NAME` for attribution
and review context. The default step is `patch`.

If a newer version exists, the CLI lists its changed files and any overlap.
`--onto-latest` submits on that version when the changes do not overlap.
Fetch again after moving an amendment onto a newer version. Otherwise a
publication refreshes the fetch note, and a change waiting for review keeps
the existing base. If the answer is lost, run the same command again to
recover the result of the saved request.

CLI publication and Cloudflare production deployments are driven by protected
Git tags. See [tagged releases](docs/operations/tagged-releases.md) for the tag
formats, required GitHub environment configuration, and the exact gates each
workflow runs.

## Local database

Start the project-owned Postgres instance with:

```bash
pnpm db:up
```

Skillplane binds Postgres to `127.0.0.1:5703` by default, leaving the standard
Postgres port available to other projects. An existing Skillplane runtime still
using the former `5432` default is remapped automatically the next time this
command runs; its Docker volume and database credentials are preserved. Explicit
custom ports remain unchanged.

`db:up` updates only the database assignments it owns in `app/.dev.vars` and
`mcp/.dev.vars`. Existing authentication, OAuth, and custom variables are
preserved.

Initialize stable local AuthFn and OAuth secrets plus Cloudflare's paired
Turnstile test credentials once:

```bash
pnpm local:init
```

This command is idempotent, keeps both Workers' OAuth pepper synchronized, uses
mode-`0600` ignored files, and never prints secret values.

Start the default Worker with authentication explicitly disabled:

```bash
pnpm dev:app:worker
```

This mode supports readiness checks and unauthenticated/public development
without establishing a remote email connection. To exercise the complete
AuthFn email-OTP flow through the real Cloudflare Email Service binding, use:

```bash
pnpm dev:app:auth
```

Authenticated local development requires `pnpm local:init`, Wrangler access to
the Skillplane Cloudflare account, and an onboarded sender. The checked-in local
configuration uses Cloudflare's official always-pass Turnstile test pair; a
custom site-key/secret pair can be placed together in `app/.dev.vars`.
Production configuration is separate and always forces OTP authentication,
production Turnstile credentials, and the Cloudflare email provider.

## MCP usage

Skillplane exposes a stateless MCP server over Streamable HTTP. Every MCP request
must authenticate with either an OAuth access token or a scoped Skillplane agent
credential.

| Environment                     | Transport       | Authentication  | URL                              | Headers                               |
| ------------------------------- | --------------- | --------------- | -------------------------------- | ------------------------------------- |
| Local Skillplane                | Streamable HTTP | Request headers | `http://127.0.0.1:5701/mcp`      | `Authorization=Bearer spk_your_token` |
| Hosted Skillplane               | Streamable HTTP | Auto (OAuth)    | `https://mcp.skillplane.dev/mcp` | Leave empty                           |
| Hosted with an agent credential | Streamable HTTP | Request headers | `https://mcp.skillplane.dev/mcp` | `Authorization=Bearer spk_your_token` |

Do not select **No auth**. The Skillplane MCP endpoint requires a bearer
credential for every request.

### Local connection

Start the local MCP worker:

```bash
pnpm dev:mcp
```

Create an agent credential from **Skillplane → Settings → Agent credentials**.
For complete read, creation, amendment, and context testing, use an `Editor` credential
with these scopes:

- `skills:read`
- `skills:write`
- `skills:amend`
- `contexts:read`
- `contexts:write`

Candidate approval and rejection require a user OAuth
token with `skills:publish` and an `Admin` or `Owner` workspace role.

The credential is displayed only once. In clients whose request-header field
uses `key=value` syntax, enter:

```text
Authorization=Bearer spk_your_token
```

Use **Request headers** for ordinary loopback development. To validate **Auto**
against the local authorization server and database, use the complete tunneled
OAuth workflow below.

The client must run on the same machine to reach `127.0.0.1`. A cloud-hosted MCP
client cannot connect to the local endpoint.

### Complete local OAuth through Cloudflare Tunnel

The loopback endpoint is sufficient for request-header credentials and automated
tests. To exercise a real MCP client's OAuth discovery, browser consent, token
exchange, and authenticated MCP call against the local database, route two stable
HTTPS hostnames through one named Cloudflare Tunnel:

```bash
cloudflared tunnel create skillplane-local
cloudflared tunnel route dns skillplane-local app-local.skillplane.dev
cloudflared tunnel route dns skillplane-local mcp-local.skillplane.dev
```

Save the following configuration as `.data/cloudflared.yml`. Replace
`YOUR_TUNNEL_ID` with the ID returned for `skillplane-local` and point
`credentials-file` at that tunnel's generated JSON credentials file:

```yaml
tunnel: YOUR_TUNNEL_ID
credentials-file: /absolute/path/to/YOUR_TUNNEL_ID.json
ingress:
  - hostname: app-local.skillplane.dev
    service: http://127.0.0.1:5700
  - hostname: mcp-local.skillplane.dev
    service: http://127.0.0.1:5701
  - service: http_status:404
```

After creating the tunnel and DNS routes, configure the exact OAuth identities:

```bash
pnpm db:up
pnpm local:init
pnpm local:oauth:configure -- \
  --app-url https://app-local.skillplane.dev \
  --mcp-url https://mcp-local.skillplane.dev
```

Start `pnpm dev:app:auth`, `pnpm dev:mcp`, and `pnpm local:tunnel` in separate
terminals. Authenticated local startup requires the authorized development sender
`no-reply@auth-dev.skillplane.dev`; it does not send through the production mail
identity. Then run:

```bash
pnpm test:local:oauth
```

The verifier dynamically registers a loopback client, opens the browser for OTP
sign-in and consent, exchanges the PKCE authorization code, connects to MCP with
the resulting access token, calls `workspaces_list`, and revokes the token. The
tunnel must not require a separate Cloudflare Access login because OAuth discovery
and token endpoints must remain reachable by the MCP client.

#### Codex

Keep the credential out of the Codex configuration by referencing an environment
variable:

```bash
codex mcp add skillplane_local \
  --url http://127.0.0.1:5701/mcp \
  --bearer-token-env-var SKILLPLANE_LOCAL_MCP_TOKEN
```

Set `SKILLPLANE_LOCAL_MCP_TOKEN` to the `spk_...` credential before starting
Codex. On macOS, Codex Desktop can receive it through the launch environment:

```bash
launchctl setenv SKILLPLANE_LOCAL_MCP_TOKEN 'spk_your_token'
```

Fully quit and reopen Codex, then start a new task so the MCP tools are
discovered.

### Hosted connection

For an interactive user, configure the hosted endpoint with **Auto**
authentication and leave request headers empty. The client discovers Skillplane
OAuth and obtains a user-bound access token after login and consent.

For CI, headless agents, or organization-owned agents, use **Request headers**
with a scoped Skillplane agent credential instead.

The hosted endpoint must be deployed and reachable over HTTPS before a
cloud-hosted client can connect to it.

### Exposed tools

The MCP server registers 41 tools.

Discover and retrieve:

- `workspaces_list`
- `skills_list`
- `skills_search`
- `skill_retrieve`
- `skill_asset_retrieve`
- `skill_versions_list`
- `skill_versions_diff`

Observed usage:

- `skill_usage_report`

Native composition and verification (format-v2 is MCP-native; do not stitch only the parent skill):

- `skill_resolve`
- `skill_verification_plan_get`
- `skill_execution_report`
- `skill_composition_candidate_create`
- `skill_dependency_upgrades_get`
- `skill_dependency_upgrade`
- `skill_version_lifecycle_update`
- `skill_verification_run_start`
- `skill_verification_run_get`
- `skill_verification_evidence_add`
- `skill_verification_run_complete`

Skill lifecycle:

- `skill_create`
- `skill_visibility_update`
- `skill_archive`
- `skill_restore`

Improve and review:

- `skill_amend`
- `skill_candidates_list`
- `skill_candidates_waiting`
- `skill_candidate_approve`
- `skill_candidate_reject`
- `skill_candidate_withdraw`
- `skill_amendment_policy_get`
- `skill_amendment_policy_update`

Contexts:

- `contexts_list`
- `context_get`
- `context_create`
- `context_update`
- `context_archive`
- `context_restore`
- `context_knowledge_history`
- `context_notes_list`
- `context_knowledge_update`
- `context_note_upsert`

For a composed (format-v2) skill, call `skill_resolve` for the locked dependency
closure and verification plan rather than executing only the parent. See
`docs/architecture/skill-composition.md`.

To retrieve all of the authenticated principal's skills without already knowing
a workspace ID, call `workspaces_list`, then call `skills_list` for each returned
workspace until `nextCursor` is `null`. `skills_search` remains the ranked
full-text operation and intentionally requires a non-empty query.

To manage contextual knowledge without out-of-band identifiers, continue from a
listed skill with `contexts_list`. Authorized agents with `contexts:write` can
then use `context_create`, `context_update`, `context_archive`, and
`context_restore`. Metadata and lifecycle writes require the exact `updatedAt`
returned by the latest context read/list/mutation. Knowledge remains immutable:
use `context_knowledge_update` to append a revision and
`context_knowledge_history` to exhaust its history.

The skill lifecycle follows the same discovery-first model. OAuth users with
`skills:write` can create skills, change visibility, and archive or restore them.
Agents propose immutable versions through `skill_amend`; authorized reviewers
use `skill_candidates_list` to see one skill’s review history or
`skill_candidates_waiting` to page through waiting changes across a workspace.
The sender can withdraw a pending change with `skill_candidate_withdraw`.
Publishing a new version closes waiting changes whose published base it supersedes.

Signed-in workspace members can use
`GET /api/v1/workspaces/:workspaceId/waiting-changes` to list visible reviews.
The original sender can use
`POST /api/v1/workspaces/:workspaceId/waiting-changes/:reviewId/withdraw`
with `skills:amend`, a `reason` in the body, and an `Idempotency-Key` header.

An access key with `skills:policy` may use `skill_amendment_policy_update` inside
the workspace rule. The first version of a new skill is published at once and is outside the rule.
Workspace owners can inspect or update per-skill amendment policy, and
`skill_versions_diff` compares any two visible versions without downloading the
entire bundles. State-changing tools require an idempotency key. Approval,
rejection, and policy updates also take the latest `updatedAt` concurrency token.

OAuth refresh requests may omit the RFC 8707 `resource` parameter for clients
that do not repeat it during refresh, including affected Codex releases. In
that case Skillplane derives the audience from the stored refresh token and
still rejects duplicate or explicitly mismatched resources. Authorization-code
exchange continues to require the exact MCP resource.

Tool calls require caller-declared agent, model, client, run, session, and
conversation metadata. Authenticated user or service-principal identity is
derived and verified by Skillplane rather than accepted from those caller
fields.

## Licence

- **Application and server** (everything in this repository except the packages listed below): [GNU AGPL-3.0](LICENSE). Copyright (c) 2026 21n and contributors, except third-party files, which keep their own licences and notices.
- **The packages listed under [MIT packages](#mit-packages):** MIT, each with its own `LICENSE` file.
- **Commercial licence:** if the AGPL does not suit how you want to use or host Skillplane, a commercial licence is available on request. See [skillplane.dev/pricing](https://skillplane.dev/pricing) (Enterprise) or write to contact@skillplane.dev.

Source in this repository was MIT-licensed before this change. Every version of the `skillplane` npm package from 0.1.1 that was published before this change stays under MIT (0.1.0 was published without a licence). The application and server are AGPL-3.0 from the commit that adds this section, and the `skillplane` CLI remains MIT.

The CLI build checks that every bundled workspace package declares MIT and includes its own `LICENSE`. The MIT grant covers the code that 21n owns or has the right to license, including contributions made under the CLA. If you rebuild the CLI, follow the licences of the packages it contains. Bundled third-party libraries keep their own licences, which are included in the CLI's `dist/THIRD-PARTY-NOTICES.txt`.

### MIT packages

- `skillplane` (`packages/local-runtime`): the CLI, published to npm.
- `@skillplane/mcp-schema` (`packages/mcp-schema`), `@skillplane/shared-domain` (`packages/shared-domain`), and `@skillplane/storage` (`packages/storage`): private workspace packages bundled into the CLI.
