import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import type * as datafnServer from "@datafn/server";
import { createDatafnEd25519RouteTicketVerifier } from "@datafn/server";
import { describe, expect, it, vi } from "vitest";
import type { RuntimeBindings } from "@skillplane/config";
import type { ApiServices } from "./context.js";
import {
  buildApiServices,
  closeApiServices,
  createApiServiceProvider,
} from "./services.js";

vi.mock("@datafn/server", async (importOriginal) => {
  const original = await importOriginal<typeof datafnServer>();
  return {
    ...original,
    // Stand in for the control database; the rest of the configuration is real.
    createDatafnRouteBootstrap: (config: datafnServer.DatafnRouteBootstrapConfig) =>
      original.createDatafnRouteBootstrap({
        ...config,
        authenticate: () => ({ subject: "user:one", namespace: "workspace:one" }),
        directory: {
          ...config.directory,
          get: async (namespace) => ({
            namespace,
            regionId: "in-south",
            epoch: 1,
            state: "active",
            updatedAt: new Date(),
          }),
        },
      }),
  };
});

function disposableServices() {
  const datafnClose = vi.fn(async () => undefined);
  const emailClose = vi.fn(async () => undefined);
  const databaseClose = vi.fn(async () => undefined);
  const controlDatabaseClose = vi.fn(async () => undefined);
  const services = {
    datafn: { close: datafnClose },
    email: { close: emailClose },
    database: { close: databaseClose },
    controlDatabase: { close: controlDatabaseClose },
  } as unknown as ApiServices;
  return {
    services,
    datafnClose,
    emailClose,
    databaseClose,
    controlDatabaseClose,
  };
}

describe("createApiServiceProvider", () => {
  it("creates a request-scoped service graph for every invocation", async () => {
    const first = disposableServices();
    const second = disposableServices();
    const build = vi
      .fn<() => Promise<ApiServices>>()
      .mockResolvedValueOnce(first.services)
      .mockResolvedValueOnce(second.services);
    const provider = createApiServiceProvider({}, build);
    const bindings = {} as RuntimeBindings;

    const [left, right] = await Promise.all([provider(bindings), provider(bindings)]);
    await provider.release?.(left);

    expect(left).toBe(first.services);
    expect(right).toBe(second.services);
    expect(build).toHaveBeenCalledTimes(2);
    expect(first.datafnClose).toHaveBeenCalledOnce();
    expect(first.emailClose).toHaveBeenCalledOnce();
    expect(first.databaseClose).toHaveBeenCalledOnce();
    expect(first.controlDatabaseClose).toHaveBeenCalledOnce();
    expect(second.datafnClose).not.toHaveBeenCalled();
    expect(second.controlDatabaseClose).not.toHaveBeenCalled();
  });

  it("allows a failed initialization to be retried", async () => {
    const ready = disposableServices();
    const build = vi
      .fn<() => Promise<ApiServices>>()
      .mockRejectedValueOnce(new Error("temporary startup failure"))
      .mockResolvedValueOnce(ready.services);
    const provider = createApiServiceProvider({}, build);
    const bindings = {} as RuntimeBindings;

    await expect(provider(bindings)).rejects.toThrow("temporary startup failure");
    await expect(provider(bindings)).resolves.toBe(ready.services);
    expect(build).toHaveBeenCalledTimes(2);
  });
});

describe("DataFn route tickets", () => {
  it("are issued for queries only", async () => {
    const keys = generateKeyPairSync("ed25519");
    const topology = readFileSync(
      new URL("../../../deployment/topology.production.json", import.meta.url),
      "utf8",
    );
    const objectStorage = {
      head: async () => null,
      get: async () => null,
      put: async () => null,
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    };
    const services = await buildApiServices(
      {
        RUNTIME_ENV: "production",
        DATABASE_ADAPTER: "postgres",
        AUTH_MODE: "otp",
        SKILLPLANE_ROLE: "gateway",
        SKILLPLANE_TOPOLOGY: topology,
        CONTROL_HYPERDRIVE: {
          connectionString: `postgresql://${["test", "test"].join(":")}@control.invalid/test`,
        },
        PUBLIC_SKILL_BUNDLES: objectStorage,
        AUTHFN_SECRET: "test-authfn-secret-".repeat(2),
        OAUTH_TOKEN_PEPPER: "test-oauth-pepper-".repeat(2),
        WORKSPACE_ROUTING_KEYS: JSON.stringify({
          current: "test-routing-secret-".repeat(2),
          previous: "test-previous-secret-".repeat(2),
        }),
        AUTHFN_PLACEMENT_SUBJECT_SECRET: "test-placement-secret-".repeat(2),
        DATAFN_DIRECT_ENABLED: "true",
        DATAFN_DIRECT_WORKSPACES: "*",
        DATAFN_ROUTE_ACTIVE_KEY_ID: "current",
        DATAFN_ROUTE_PRIVATE_KEY_PEM: keys.privateKey.export({
          type: "pkcs8",
          format: "pem",
        }) as string,
      },
      { authentication: "oauth-only" },
    );
    try {
      const response = await services.datafnBootstrap?.(
        new Request("https://app.example/api/v1/datafn/route", { method: "POST" }),
      );
      expect(response?.status).toBe(200);
      const { ticket } = (await response?.json()) as { ticket: string };
      const verifier = createDatafnEd25519RouteTicketVerifier({
        publicKeys: { current: keys.publicKey },
      });
      expect((await verifier.verify(ticket)).scopes).toEqual(["query"]);
    } finally {
      await closeApiServices(services);
    }
  });
});
