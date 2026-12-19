# Agent instructions

## Codex hooks (Entire)

- Entire's Codex hooks live in the global Codex config (`~/.codex/hooks.json`). Do not add or commit a repo-level `.codex/hooks.json`.
- `entire enable` and `entire agent add codex` write `.codex/hooks.json` into the repo. If you run either one, delete that file afterwards; it is gitignored so it should never reach a commit.
- If the Entire hooks are missing on your machine, add them to `~/.codex/hooks.json`, not to this repo.

## UI components

Build every control in `app/src` from `@skillplane/ui` (`packages/ui`): no raw `<button>`, `<input>`, `<select>` or `<textarea>`, native `title=` tooltips (add a tooltip to the kit when you need one), arbitrary `text-[..]` sizes or `z-[..]` values, or hand-rolled portals and overlays. `pnpm ui-kit:check` (part of `pnpm lint:design-system` and the `ui-kit-components` pull request job) blocks new ones against the merge base with `origin/dev`; `pnpm ui-kit:report` lists existing ones. Mark a genuine exception with a `ui-kit-exempt: <reason>` comment on the line, on the line above, or inside the tag; it covers that line, the next line and the whole tag.
