export async function fetchPostHog(
  url: string,
  options: RequestInit,
): Promise<Response> {
  let response: Response;
  try {
    response = await globalThis.fetch(url, options);
  } catch {
    throw new Error("PostHog request failed");
  }
  if (response.ok) return response;

  // The SDK logs rejected response bodies. Keep the status and discard data
  // that an ingestion endpoint might have echoed in its headers or body.
  await response.body?.cancel().catch(() => undefined);
  return new Response(null, { status: response.status });
}
