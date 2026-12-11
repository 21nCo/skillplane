// The public origin and base path the docs are served from (next.config.mjs basePath).
export const DOCS_ORIGIN = "https://skillplane.dev";
export const DOCS_BASE_PATH = "/docs";

/**
 * Self-referencing canonical URL for a docs page, from its Fumadocs page URL
 * ("/" for the index, "/setup", "/guides/add-context", ...). No trailing slash,
 * no query string or fragment, so http, www, trailing-slash and tracking-parameter
 * copies all point at one URL.
 *
 * @param {string} pageUrl
 * @returns {string}
 */
export function canonicalDocsUrl(pageUrl) {
  const path = pageUrl.split(/[?#]/, 1)[0].replace(/\/+$/, "");
  const normalized = path === "" || path.startsWith("/") ? path : `/${path}`;
  return `${DOCS_ORIGIN}${DOCS_BASE_PATH}${normalized}`;
}
