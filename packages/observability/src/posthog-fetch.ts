const WEEKDAY = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const LONG_WEEKDAY = "(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)";
const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const TIME = String.raw`\d{2}:\d{2}:\d{2}`;
const HTTP_DATES = [
  new RegExp(String.raw`^${WEEKDAY}, \d{2} ${MONTH} \d{4} ${TIME} GMT$`, "u"),
  new RegExp(String.raw`^${LONG_WEEKDAY}, \d{2}-${MONTH}-\d{2} ${TIME} GMT$`, "u"),
  new RegExp(String.raw`^${WEEKDAY} ${MONTH} (?: \d|\d{2}) ${TIME} \d{4}$`, "u"),
];

function normalizeRetryAfter(value: string | null): string | null {
  if (!value) return null;
  if (/^\d+$/u.test(value)) {
    const seconds = Number(value);
    return Number.isFinite(seconds)
      ? String(Math.min(seconds, Number.MAX_SAFE_INTEGER))
      : null;
  }
  if (!HTTP_DATES.some((pattern) => pattern.test(value))) return null;
  // The obsolete asctime HTTP date omits the timezone but is always GMT.
  const timestamp = Date.parse(value.endsWith(" GMT") ? value : `${value} GMT`);
  return Number.isFinite(timestamp) ? new Date(timestamp).toUTCString() : null;
}

export async function fetchPostHog(
  url: string,
  options: RequestInit,
): Promise<Response> {
  let response: Response;
  try {
    response = await globalThis.fetch(url, options);
  } catch {
    const error = new Error("PostHog request failed");
    if (options.signal?.aborted) error.name = "AbortError";
    throw error;
  }
  if (response.ok) return response;

  // The SDK logs rejected responses. Preserve retry timing and discard values
  // that an ingestion endpoint might have echoed in other headers or the body.
  await response.body?.cancel().catch(() => undefined);
  const retryAfter = normalizeRetryAfter(response.headers.get("retry-after"));
  const headers: Record<string, string> = retryAfter
    ? { "retry-after": retryAfter }
    : {};
  return new Response(null, { status: response.status, headers });
}
