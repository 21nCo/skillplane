import { AwsClient } from "aws4fetch";
import { setTimeout } from "node:timers/promises";

export function createR2ObjectRequests(
  environment = process.env,
  transport = fetch,
) {
  const accountId = environment.CLOUDFLARE_ACCOUNT_ID;
  const accessKeyId = environment.SKILLPLANE_R2_ACCESS_KEY_ID;
  const secretAccessKey = environment.SKILLPLANE_R2_SECRET_ACCESS_KEY;
  if (!/^[a-f0-9]{32}$/u.test(accountId ?? "") ||
      [accessKeyId, secretAccessKey].some((key) => typeof key !== "string" || !key || /[^A-Za-z0-9_-]/u.test(key))) {
    throw new Error("R2_CONDITIONAL_CREATE_CREDENTIALS_REQUIRED");
  }
  const client = new AwsClient({
    accessKeyId,
    secretAccessKey,
    region: "auto",
    service: "s3",
  });
  async function request(method, bucket, key, bytes, conditional = false) {
    const headers = method === "PUT" ? { "Content-Type": "application/zip" } : {};
    if (conditional) headers["If-None-Match"] = "*";
    // A retry of a mutation without a precondition could affect a newer object.
    const attempts = method === "GET" || conditional ? 3 : 1;
    const label = conditional ? "R2_CONDITIONAL_CREATE" : `R2_OBJECT_${method}`;
    for (let attempt = 1; ; attempt++) {
      const controller = new AbortController();
      let signed;
      try {
        const url = `https://${accountId}.r2.cloudflarestorage.com/${encodeURIComponent(bucket)}/${key.split("/").map(encodeURIComponent).join("/")}`;
        signed = await client.sign(url, {
          method, headers, body: bytes, redirect: "error", signal: controller.signal,
        });
      } catch {
        throw new Error("R2_OBJECT_SIGNING_FAILED");
      }
      // Allow four concurrent uploads to share a 1 Mbit/s link.
      const timer = globalThis.setTimeout(() => controller.abort(), 30_000 + Math.ceil((bytes?.byteLength ?? 0) * 4 / 125));
      let failure;
      try {
        let response = await transport(signed);
        const { status } = response;
        if (method === "GET" && response.body && (response.ok || status === 404)) {
          timer.refresh();
          response = new Response(response.body.pipeThrough(new TransformStream({
            transform(chunk, stream) {
              if (chunk.byteLength) timer.refresh();
              stream.enqueue(chunk);
            },
          }), { signal: controller.signal }), { status });
        }
        if (response.ok && method === "GET") {
          return new Uint8Array(await response.arrayBuffer());
        }
        if (method === "GET" && status === 404) {
          if (/<Code>NoSuchKey<\/Code>/u.test(await response.text())) return null;
        } else {
          await response.body?.cancel();
        }
        if (conditional && status === 412) return "exists";
        if (response.ok) return "created";
        if (status !== 408 && status !== 429 && status < 500) {
          throw new R2ResponseError(`${label}_FAILED:${status}`);
        }
        failure = status;
      } catch (error) {
        if (error instanceof R2ResponseError) throw error;
        failure = "TRANSPORT";
      } finally {
        clearTimeout(timer);
      }
      if (attempt === attempts) throw new Error(`${label}_FAILED:${failure}`);
      await setTimeout(100 * attempt);
    }
  }
  return {
    read: (bucket, key) => request("GET", bucket, key),
    put: (bucket, key, bytes) => request("PUT", bucket, key, bytes),
    delete: (bucket, key) => request("DELETE", bucket, key),
    putIfAbsent: (bucket, key, bytes) => request("PUT", bucket, key, bytes, true),
  };
}

class R2ResponseError extends Error {}

/** S3 conditional writes are atomic at R2. */
export function createR2ConditionalWriter(environment, transport) {
  return createR2ObjectRequests(environment, transport).putIfAbsent;
}
