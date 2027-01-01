import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { AwsClient } from "aws4fetch";
import { createR2ConditionalWriter, createR2ObjectRequests } from "./lib/r2-conditional-create.mjs";
import { WranglerR2MigrationStore } from "./lib/wrangler-r2-migration-store.mjs";

const credentials = {
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  SKILLPLANE_R2_ACCESS_KEY_ID: "test-only-access-key",
  SKILLPLANE_R2_SECRET_ACCESS_KEY: "test-only-signing-material",
};

it("validates both credentials before signing and hides all signing exception details", async (t) => {
  const accessKey = credentials.SKILLPLANE_R2_ACCESS_KEY_ID;
  const secret = credentials.SKILLPLANE_R2_SECRET_ACCESS_KEY;
  const signature = "test-only-signature";
  const signer = t.mock.method(AwsClient.prototype, "sign", async () => {
    throw new Error(`Authorization: ${accessKey} ${signature}`, { cause: new Error(secret) });
  });
  const transport = () => assert.fail("A failed signature must never reach transport");
  const sanitized = (code) => (error) => {
    assert.equal(error.message, code);
    assert.equal(error.cause, undefined);
    for (const value of [accessKey, secret, signature, "Authorization:"]) {
      assert.ok(!error.message.includes(value));
      assert.ok(!error.stack.includes(value));
    }
    return true;
  };
  for (const field of ["SKILLPLANE_R2_ACCESS_KEY_ID", "SKILLPLANE_R2_SECRET_ACCESS_KEY"]) {
    for (const suffix of [" ", "\n", "\r\n"]) {
      assert.throws(
        () => createR2ObjectRequests({ ...credentials, [field]: credentials[field] + suffix }, transport),
        sanitized("R2_CONDITIONAL_CREATE_CREDENTIALS_REQUIRED"),
      );
    }
  }
  assert.equal(signer.mock.callCount(), 0);
  const client = createR2ObjectRequests(credentials, transport);
  await assert.rejects(client.read("test-bucket", "workspaces/example.zip"), sanitized("R2_OBJECT_SIGNING_FAILED"));
  assert.equal(signer.mock.callCount(), 1);
});

it("transfers four 9 MiB files in both directions over a simulated shared 1 Mbit/s link", async (t) => {
  // Node's mock timers do not reschedule Timeout.refresh().
  let now = 0;
  const timers = new Set();
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    const timer = { callback, deadline: now + delay, refresh() { this.deadline = now + delay; } };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer) => timers.delete(timer));
  t.mock.method(AbortSignal, "timeout", (delay) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), delay);
    return controller.signal;
  });
  const tick = (elapsed) => {
    now += elapsed;
    for (const timer of timers) {
      if (timer.deadline > now) continue;
      timers.delete(timer);
      timer.callback();
    }
  };
  const bytes = new Uint8Array(9 * 1024 * 1024).fill(65);
  const chunkSize = bytes.byteLength / 12;
  const perChunkMs = Math.ceil(chunkSize * 4 / 125);
  const keys = Array.from({ length: 4 }, (_, index) => `workspaces/test-file-${index}.zip`);
  for (const method of ["GET", "PUT"]) {
    const sessions = [];
    const ready = Promise.withResolvers();
    const client = createR2ObjectRequests(credentials, async (request) => {
      assert.equal(request.method, method);
      let send;
      let finish;
      const result = method === "GET"
        ? new Response(new ReadableStream({ start(controller) { send = controller; } }))
        : new Promise((resolve) => { finish = resolve; });
      sessions.push({ request, send, finish });
      if (sessions.length === keys.length) ready.resolve();
      return result;
    });
    const done = Promise.all(keys.map((key) => method === "GET"
      ? client.read("test-bucket", key) : client.put("test-bucket", key, bytes)));
    await ready.promise;
    await flush();
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      tick(perChunkMs);
      for (const { request, send } of sessions) {
        assert.equal(request.signal.aborted, false);
        send?.enqueue(bytes.subarray(offset, offset + chunkSize));
      }
      await flush();
    }
    for (const { request, send, finish } of sessions) {
      if (send) send.close();
      else {
        assert.deepEqual(new Uint8Array(await request.arrayBuffer()), bytes);
        finish(new Response(null, { status: 200 }));
      }
    }
    const results = await done;
    if (method === "GET") for (const received of results) assert.deepEqual(received, bytes);
    assert.equal(sessions.length, keys.length);
  }
});

it("abandons a read that falls silent for 30 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stalled = Promise.withResolvers();
  let reads = 0;
  const client = createR2ObjectRequests(credentials, async (request) => {
    reads++;
    if (reads !== 1) return new Response(null, { status: 503 });
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
    });
    stalled.resolve(request.signal);
    return new Response(stream);
  });
  const result = assert.rejects(client.read("test-bucket", "workspaces/stalled.zip"), /R2_OBJECT_GET_FAILED:503/u);
  const signal = await stalled.promise;
  await flush();
  t.mock.timers.tick(29_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  await flush();
  t.mock.timers.tick(100);
  await flush();
  t.mock.timers.tick(200);
  await result;
  assert.equal(reads, 3);
});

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
