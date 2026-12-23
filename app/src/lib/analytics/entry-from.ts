const ENTRY_FROM_PARAM = "entry_from";
const REMOVED_STATE_KEY = "skillplane.entry-from-removed";

/** Parses the URL so that a percent-encoded spelling of the name is removed too. */
export function withoutEntryFrom(href: string): string {
  try {
    const url = new URL(href, location.href);
    if (!url.searchParams.has(ENTRY_FROM_PARAM)) return href;
    url.searchParams.delete(ENTRY_FROM_PARAM);
    return url.href;
  } catch {
    return "";
  }
}

/** Takes `entry_from` out of the address bar and reports whether it was there. */
export function removeEntryFromAddress(): boolean {
  if (typeof location === "undefined") return false;
  const href = withoutEntryFrom(location.href);
  if (href === location.href) return false;
  // SvelteKit's replaceState is not available until its router has started.
  history.replaceState({ ...history.state, [REMOVED_STATE_KEY]: true }, "", href);
  return true;
}

/**
 * Reads the values to save. Returns undefined when a refresh or a step back reaches
 * an address that already had its value removed, so the saved one must be kept.
 */
export function readEntryFrom(url: URL): readonly string[] | undefined {
  const values = url.searchParams.getAll(ENTRY_FROM_PARAM);
  const state = history.state as Record<string, unknown> | null;
  return values.length === 0 && state?.[REMOVED_STATE_KEY] === true
    ? undefined
    : values;
}
