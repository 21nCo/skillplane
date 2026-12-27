import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasWorkerDatabaseBinding,
  loadBrowserSession,
} from "../../src/lib/server/browser-session.js";

const internal = vi.hoisted(() => ({
  fetch: vi.fn<(request: Request) => Promise<Response>>(),
}));

vi.mock("$lib/server/api.js", () => ({
  api: internal,
  runtimeBindings: (platform: App.Platform) => platform.env,
}));

const VISITS_PER_ADDRESS = 5;

const signedOut = () => Response.json({ ok: true, data: { session: null } });

/** Stands in for the API: answers a fixed number of visits per address. */
function countVisitsPerAddress() {
  const visits = new Map<string | null, number>();
  internal.fetch.mockImplementation((request) => {
    const address = request.headers.get("cf-connecting-ip");
    const count = (visits.get(address) ?? 0) + 1;
    visits.set(address, count);
    return Promise.resolve(
      count > VISITS_PER_ADDRESS ? new Response(null, { status: 429 }) : signedOut(),
    );
  });
}

function visit(
  headers: Record<string, string>,
  env: Partial<App.Platform["env"]> = { DATABASE_URL: "postgresql://local" },
) {
  const url = new URL("https://app.example.test/sign-in");
  return loadBrowserSession({
    platform: { env } as App.Platform,
    request: new Request(url, { headers }),
    url,
  });
}

async function passedOn(headers: Record<string, string>) {
  await visit(headers);
  const request = internal.fetch.mock.lastCall?.[0];
  if (!request) throw new Error("The internal request is required");
  return request.headers;
}

describe("browser session database binding detection", () => {
  it("uses the in-worker API for topology gateways", () => {
    expect(
      hasWorkerDatabaseBinding({ CONTROL_HYPERDRIVE: {} } as App.Platform["env"]),
    ).toBe(true);
  });

  it("preserves legacy and direct database deployments", () => {
    expect(hasWorkerDatabaseBinding({ HYPERDRIVE: {} } as App.Platform["env"])).toBe(
      true,
    );
    expect(
      hasWorkerDatabaseBinding({
        DATABASE_URL: "postgresql://local",
      } as App.Platform["env"]),
    ).toBe(true);
  });

  it("falls back to HTTP outside a Worker database runtime", () => {
    expect(hasWorkerDatabaseBinding(undefined)).toBe(false);
    expect(hasWorkerDatabaseBinding({} as App.Platform["env"])).toBe(false);
  });
});

describe("internal session request", () => {
  beforeEach(() => {
    internal.fetch.mockReset();
    internal.fetch.mockImplementation(() => Promise.resolve(signedOut()));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes the address and the cookie of the request on", async () => {
    const headers = await passedOn({
      cookie: "session=test-session",
      "cf-connecting-ip": "192.0.2.1",
    });
    expect(headers.get("cf-connecting-ip")).toBe("192.0.2.1");
    expect(headers.get("cookie")).toBe("session=test-session");
  });

  it("returns the session of the internal answer", async () => {
    const session = { user: { id: "test-user" } };
    internal.fetch.mockResolvedValue(Response.json({ ok: true, data: { session } }));
    await expect(visit({ "cf-connecting-ip": "192.0.2.1" })).resolves.toEqual(session);
  });

  it("passes the address on without surrounding spaces", async () => {
    // Headers trims HTTP whitespace itself, so use a space it keeps.
    const headers = await passedOn({ "cf-connecting-ip": "\u00a0192.0.2.1\u00a0" });
    expect(headers.get("cf-connecting-ip")).toBe("192.0.2.1");
  });

  it("answers visits from different addresses", async () => {
    countVisitsPerAddress();
    for (let index = 1; index <= VISITS_PER_ADDRESS * 4; index += 1) {
      await expect(
        visit({ "cf-connecting-ip": `192.0.2.${String(index)}` }),
      ).resolves.toBeNull();
    }
  });

  it("counts visits from one address together", async () => {
    countVisitsPerAddress();
    const headers = { "cf-connecting-ip": "192.0.2.1" };
    for (let index = 0; index < VISITS_PER_ADDRESS; index += 1) {
      await expect(visit(headers)).resolves.toBeNull();
    }
    await expect(visit(headers)).rejects.toMatchObject({ status: 503 });
  });

  it.each([
    ["x-forwarded-for", "198.51.100.7"],
    ["x-real-ip", "198.51.100.7"],
    ["true-client-ip", "198.51.100.7"],
    ["forwarded", "for=198.51.100.7"],
  ])("does not read the address from %s", async (name, value) => {
    const alone = await passedOn({ [name]: value });
    expect([...alone.keys()]).toEqual(["accept"]);

    const both = await passedOn({
      [name]: value,
      "cf-connecting-ip": "192.0.2.1",
    });
    expect([...both.keys()]).toEqual(["accept", "cf-connecting-ip"]);
    expect(both.get("cf-connecting-ip")).toBe("192.0.2.1");
  });

  it.each<Record<string, string>>([
    {},
    { "cf-connecting-ip": "" },
    { "cf-connecting-ip": "  " },
  ])("passes no address on when the request has none: %j", async (headers) => {
    expect((await passedOn(headers)).has("cf-connecting-ip")).toBe(false);
  });

  it("passes no address on over HTTP", async () => {
    const fetch = vi.fn<(request: Request) => Promise<Response>>(() =>
      Promise.resolve(signedOut()),
    );
    vi.stubGlobal("fetch", fetch);
    await visit(
      { cookie: "session=test-session", "cf-connecting-ip": "192.0.2.1" },
      {},
    );
    expect(internal.fetch).not.toHaveBeenCalled();
    const headers = fetch.mock.lastCall?.[0].headers;
    expect(headers?.get("cookie")).toBe("session=test-session");
    expect(headers?.has("cf-connecting-ip")).toBe(false);
  });
});
