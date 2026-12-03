function normalizeRetryAfter(value: string | null): string | null {
  if (!value) return null;
  if (/^\d+$/u.test(value)) {
    const seconds = Number(value);
    return Number.isFinite(seconds)
      ? String(Math.min(seconds, Number.MAX_SAFE_INTEGER))
      : null;
  }
  // Match the SDK's date parsing and forward only a canonical date value.
  const timestamp = Date.parse(value);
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
  const headers = retryAfter ? { "retry-after": retryAfter } : {};
  return new Response(null, { status: response.status, headers });
}
