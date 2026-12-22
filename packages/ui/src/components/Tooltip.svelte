<script module lang="ts">
  import { getContext, setContext } from "svelte";

  const tooltipTopBoundary = Symbol();

  export function setTooltipTopBoundary(getBoundary: () => HTMLElement | undefined) {
    setContext(tooltipTopBoundary, getBoundary);
  }
</script>

<script lang="ts">
  import type { Snippet } from "svelte";

  let {
    text,
    class: className,
    children,
  }: {
    text: string;
    class?: string;
    /** The noninteractive content of the focusable trigger. */
    children?: Snippet;
  } = $props();

  const getTopBoundary = getContext<(() => HTMLElement | undefined) | undefined>(
    tooltipTopBoundary,
  );
  const id = $props.id();
  let trigger: HTMLSpanElement;
  let popup: HTMLSpanElement;
  let hovered = $state(false);
  let focused = $state(false);
  let dismissed = $state(false);
  const open = $derived(Boolean(text) && (hovered || focused) && !dismissed);

  $effect(() => {
    if (!open) return;

    const element = popup;
    const triggerElement = trigger;
    const header = getTopBoundary?.();
    const topBoundary = header?.contains(triggerElement) ? undefined : header;
    let intersects = false;
    const nativePopover = "showPopover" in HTMLElement.prototype;
    element.style.visibility = "hidden";
    if (nativePopover) element.showPopover();

    function position() {
      const anchor = triggerElement.getBoundingClientRect();
      const viewport = document.documentElement;
      const contentTop = Math.max(0, topBoundary?.getBoundingClientRect().bottom ?? 0);
      const contentBottom = viewport.clientHeight;
      const visible =
        intersects &&
        contentTop < contentBottom &&
        anchor.bottom > contentTop &&
        anchor.top < contentBottom;
      element.style.visibility = visible ? "visible" : "hidden";
      if (!visible) return;

      const { width, height } = element.getBoundingClientRect();
      const left = anchor.left + (anchor.width - width) / 2;
      const rightLimit = viewport.clientWidth - width;
      element.style.left = `clamp(var(--sp-space-4), ${String(left)}px, calc(${String(rightLimit)}px - var(--sp-space-4)))`;
      const availableAbove = anchor.top - contentTop;
      const availableBelow = contentBottom - anchor.bottom;
      const above = availableAbove >= height || availableAbove > availableBelow;
      const preferredTop = above ? anchor.top - height : anchor.bottom;
      const top = Math.max(contentTop, Math.min(preferredTop, contentBottom - height));
      element.style.top = `${String(top)}px`;
    }

    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape") dismissed = true;
    }

    position();
    const observer = new ResizeObserver(position);
    observer.observe(triggerElement);
    observer.observe(element);
    if (topBoundary) observer.observe(topBoundary);
    const intersection = new IntersectionObserver(([entry]) => {
      intersects = entry?.isIntersecting === true;
      position();
    });
    intersection.observe(triggerElement);
    window.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    document.addEventListener("keydown", dismiss);

    return () => {
      observer.disconnect();
      intersection.disconnect();
      intersection.takeRecords();
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
      document.removeEventListener("keydown", dismiss);
      if (nativePopover && element.matches(":popover-open")) element.hidePopover();
    };
  });
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (The text itself triggers the tooltip on keyboard focus.) -->
<span
  bind:this={trigger}
  class={className}
  role="group"
  tabindex={text ? 0 : undefined}
  aria-describedby={text ? id : undefined}
  onpointerenter={(event) => {
    if (event.pointerType === "touch") return;
    hovered = true;
    dismissed = false;
  }}
  onpointerleave={() => (hovered = false)}
  onfocus={() => {
    focused = true;
    dismissed = false;
  }}
  onblur={() => (focused = false)}
>
  {#if children}{@render children()}{:else}{text}{/if}
  <span
    bind:this={popup}
    {id}
    role="tooltip"
    aria-live="off"
    aria-label={open ? undefined : text}
    popover="manual"
    hidden={!open}
  >
    {#if open}{text}{/if}
  </span>
</span>

<style>
  [role="tooltip"] {
    position: fixed;
    z-index: var(--sp-z-dropdown);
    inset: 0 auto auto 0;
    width: max-content;
    max-width: min(24rem, calc(100% - 2 * var(--sp-space-4)));
    box-sizing: border-box;
    margin: 0;
    border: 1px solid var(--sp-color-border-strong);
    border-radius: var(--sp-radius-md);
    padding: var(--sp-space-1) var(--sp-space-2);
    background: var(--sp-color-surface-raised);
    color: var(--sp-color-text);
    font-size: var(--sp-font-size-2);
    line-height: var(--sp-line-normal);
    overflow-wrap: anywhere;
    white-space: normal;
  }
</style>
