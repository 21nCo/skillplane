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
    const nativePopover = "showPopover" in HTMLElement.prototype;
    element.style.visibility = "hidden";
    if (nativePopover) element.showPopover();

    function position() {
      const anchor = triggerElement.getBoundingClientRect();
      const { width, height } = element.getBoundingClientRect();
      const left = anchor.left + (anchor.width - width) / 2;
      const viewport = document.documentElement;
      const rightLimit = viewport.clientWidth - width;
      element.style.left = `clamp(var(--sp-space-4), ${String(left)}px, calc(${String(rightLimit)}px - var(--sp-space-4)))`;
      const availableBelow = viewport.clientHeight - anchor.bottom;
      const above = anchor.top >= height || anchor.top > availableBelow;
      const preferredTop = above ? anchor.top - height : anchor.bottom;
      const top = Math.max(0, Math.min(preferredTop, viewport.clientHeight - height));
      element.style.top = `${String(top)}px`;
    }

    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape") dismissed = true;
    }

    position();
    const observer = new ResizeObserver(position);
    observer.observe(triggerElement);
    observer.observe(element);
    const intersection = new IntersectionObserver(([entry]) => {
      const visible = entry?.isIntersecting === true;
      if (visible) position();
      element.style.visibility = visible ? "visible" : "hidden";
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
