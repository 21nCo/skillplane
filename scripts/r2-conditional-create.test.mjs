import assert from "node:assert/strict";
import { it } from "node:test";
import { createR2ConditionalWriter } from "./lib/r2-conditional-create.mjs";
import { WranglerR2MigrationStore } from "./lib/wrangler-r2-migration-store.mjs";

const credentials = {
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  SKILLPLANE_R2_ACCESS_KEY_ID: "test-only-access-key",
  SKILLPLANE_R2_SECRET_ACCESS_KEY: "test-only-signing-material",
};

it("signs conditional writes and preserves the winner of competing publications", async () => {
  const objects = new Map();
  const writer = createR2ConditionalWriter(credentials, async (request) => {
    assert.equal(request.headers.get("if-none-match"), "*");
    assert.match(request.headers.get("authorization"), /^AWS4-HMAC-SHA256 /u);
    const key = decodeURIComponent(new URL(request.url).pathname);
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (objects.has(key)) return new Response(null, { status: 412 });
    objects.set(key, bytes);
    return new Response(null, { status: 200 });
  });
  const store = new WranglerR2MigrationStore("test-bucket", {
    conditionalWriter: writer,
  });
  store.read = async (key) => objects.get(`/test-bucket/${key}`);
  store.put = async () => assert.fail("Must never fall back to unconditional PUT");
  const key = "public/workspace:one/bundle.zip";
  const bytes = new Uint8Array([1, 2, 3]);
  const results = await Promise.all([
    store.putIfAbsent({ key, bytes }),
    store.putIfAbsent({ key, bytes }),
  ]);
  assert.deepEqual(results.sort(), ["created", "exists"]);
  await assert.rejects(
    store.putIfAbsent({ key, bytes: new Uint8Array([9]) }),
    /R2_MIGRATION_OBJECT_CONFLICT/u,
  );
  assert.deepEqual(await store.read(key), bytes);
});

it("fails closed on missing credentials and provider errors", async () => {
  assert.throws(() => createR2ConditionalWriter({}), /CREDENTIALS_REQUIRED/u);
  const writer = createR2ConditionalWriter(
    credentials,
    async () => new Response(null, { status: 403 }),
  );
  await assert.rejects(
    writer("test-bucket", "public/key", new Uint8Array([1])),
    /FAILED:403/u,
  );
});

it("retries a dropped read body and a public create whose response was lost", async () => {
  let bytes;
  let reads = 0;
  let writes = 0;
  const store = new WranglerR2MigrationStore("test-bucket", {
    environment: credentials,
    async transport(request) {
      if (request.method === "PUT") {
        assert.equal(request.headers.get("if-none-match"), "*");
        writes++;
        if (bytes) return new Response(null, { status: 412 });
        bytes = await request.arrayBuffer();
        throw new TypeError("connection closed after create");
      }
      assert.equal(request.method, "GET");
      if (++reads === 1) {
        return new Response(new ReadableStream({
          start(controller) {
            controller.error(new TypeError("connection closed during read"));
          },
        }));
      }
      return new Response(bytes);
    },
  });
  const input = { key: "public/test.zip", bytes: new Uint8Array([1, 2, 3]) };
  assert.equal(await store.putIfAbsent(input), "exists");
  assert.equal(reads, 2);
  assert.equal(writes, 2);
});

it("distinguishes a missing object and caps retries on a slow provider", async () => {
  let reads = 0;
  const store = new WranglerR2MigrationStore("test-bucket", {
    environment: credentials,
    async transport(request) {
      assert.ok(request.signal);
      if (new URL(request.url).pathname.endsWith("/missing.zip")) {
        return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      }
      reads++;
      throw new DOMException("test request timed out", "TimeoutError");
    },
  });
  assert.equal(await store.readIfPresent("workspaces/missing.zip"), null);
  await assert.rejects(store.read("workspaces/missing.zip"), /Could not read/u);
  await assert.rejects(store.read("workspaces/slow.zip"), /R2_OBJECT_GET_FAILED:TRANSPORT/u);
  assert.equal(reads, 3);
});

it("stops on an ambiguous regional write or delete and can restart the copy", async () => {
  const objects = new Map();
  const keys = ["workspaces/first.zip", "workspaces/second.zip"];
  let interrupted = false;
  let requests = 0;
  const store = new WranglerR2MigrationStore("test-bucket", {
    environment: credentials,
    async transport(request) {
      const key = new URL(request.url).pathname;
      requests++;
      if (request.method === "GET") return new Response(objects.get(key));
      if (request.method === "PUT") {
        if (!interrupted && key.endsWith(keys[1])) {
          interrupted = true;
          throw new TypeError("connection closed before write");
        }
        objects.set(key, await request.arrayBuffer());
        return new Response(null, { status: 200 });
      }
      assert.equal(request.method, "DELETE");
      return new Response(null, { status: 503 });
    },
  });
  const bytes = new Uint8Array([2, 4, 8]);
  const copy = async () => {
    for (const key of keys) await store.put(key, bytes);
  };
  await assert.rejects(copy(), /R2_OBJECT_PUT_FAILED:TRANSPORT/u);
  assert.equal(requests, 2);
  assert.equal(objects.size, 1);
  await copy();
  for (const key of keys) assert.deepEqual(await store.read(key), bytes);
  const beforeDelete = requests;
  await assert.rejects(store.delete(keys[0]), /R2_OBJECT_DELETE_FAILED:503/u);
  assert.equal(requests, beforeDelete + 1);
});
