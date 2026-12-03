const defaultPostHogHost = "https://us.i.posthog.com";
const cloudRegions = new Map([
  [defaultPostHogHost, "us"],
  ["https://app.posthog.com", "us"],
  ["https://us.posthog.com", "us"],
  ["https://us-assets.i.posthog.com", "us"],
  ["https://eu.i.posthog.com", "eu"],
  ["https://eu.posthog.com", "eu"],
  ["https://eu-assets.i.posthog.com", "eu"],
]);
const httpsAuthority = /^https:\/\/[^/\\?#@\s]+\/?$/iu;
// Only host characters that keep the origin a single, exact CSP source.
const hostnamePattern = /^[a-z0-9.:[\]-]+$/iu;

/** @param {string | undefined} [value] */
export function postHogOrigin(value, bindingName = "PUBLIC_POSTHOG_HOST") {
  const configured = value?.trim() || defaultPostHogHost;
  let url;
  try {
    if (httpsAuthority.test(configured)) url = new URL(configured);
  } catch {
    // Report all invalid origins with the binding name.
  }
  if (
    !url ||
    url.protocol !== "https:" ||
    !hostnamePattern.test(url.hostname) ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`${bindingName} must be an HTTPS origin`);
  }
  if (bindingName === "PUBLIC_POSTHOG_HOST") {
    if (url.hostname.startsWith("[")) {
      throw new Error(`${bindingName} must use a DNS hostname or IPv4 address`);
    }
    const region = postHogCloudRegion(url.origin);
    if (region) return `https://${region}.i.posthog.com`;
  }
  return url.origin;
}

/** @param {string} origin */
export function postHogCloudRegion(origin) {
  return cloudRegions.get(origin);
}

/** @param {string | undefined} [value] */
export function postHogConnectOrigins(value) {
  const origin = postHogOrigin(value);
  const region = postHogCloudRegion(origin);
  return region
    ? [`https://${region}.i.posthog.com`, `https://${region}-assets.i.posthog.com`]
    : [origin];
}
