<script lang="ts">
  // The Skillplane mark from the pinned brand version (scripts/brand.mjs writes ../brand/marks.ts): the delta for
  // dark backgrounds in the dark theme and the one for light backgrounds in the light theme. `size` is the square it
  // sits in. Each instance renames the gradients, so several marks can share a page.
  import { MARK_DARK_SVG, MARK_LIGHT_SVG } from "../brand/marks.js";

  let { size = "1.75rem" }: { size?: string } = $props();

  const id = $props.id();
  const dark = MARK_DARK_SVG.replaceAll("skillplane-mark-gradient-dark", `${id}-dark`);
  const light = MARK_LIGHT_SVG.replaceAll(
    "skillplane-mark-gradient-light",
    `${id}-light`,
  );
</script>

<span class="brand-mark" aria-hidden="true" style:width={size} style:height={size}>
  <!-- eslint-disable-next-line svelte/no-at-html-tags -- the pinned brand version's mark, checksum-verified at build time (scripts/brand.mjs); no user input. -->
  <span class="scheme-dark">{@html dark}</span>
  <!-- eslint-disable-next-line svelte/no-at-html-tags -- the pinned brand version's mark, checksum-verified at build time (scripts/brand.mjs); no user input. -->
  <span class="scheme-light">{@html light}</span>
</span>

<style>
  .brand-mark {
    display: grid;
    flex: 0 0 auto;
    place-items: center;
  }

  .brand-mark > span {
    display: contents;
  }

  .brand-mark :global(svg) {
    display: block;
    width: 92%;
    height: auto;
  }

  /* The same scheme the brand tokens pick: data-theme on the root element, else the system preference. */
  :global([data-theme="light"]) .scheme-dark,
  :global(:root:not([data-theme="light"])) .scheme-light {
    display: none;
  }

  @media (prefers-color-scheme: light) {
    :global(:root:not([data-theme])) .scheme-dark {
      display: none;
    }

    :global(:root:not([data-theme])) .scheme-light {
      display: contents;
    }
  }
</style>
