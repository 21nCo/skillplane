import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  emailSenderAddress,
  GITHUB_APP_SECRET_NAMES,
  parseGitHubAppConfig,
  parseGitHubAppInstallConfig,
  parseRuntimeConfig,
  safeConfigDiagnostic,
  type RuntimeBindings,
} from "./index.js";

const objectStorage = {
  async head() {
    return null;
  },
  async get() {
    return null;
  },
  async put() {
    return null;
  },
  delete() {
    return Promise.resolve();
  },
  async list() {
    return { objects: [] };
  },
};

const email = {
  async send() {
    return { messageId: "fixture-message" };
  },
};

const fixtureSecret = "fixture-only-secret-material-32-bytes";
const routingSecret = "routing-only-secret-material-32-bytes";

function topology() {
  return {
    version: 1,
    mode: "multi-cell",
    public: {
      appAuthority: "https://app.skillplane.dev",
      mcpResource: "https://mcp.skillplane.dev/mcp",
    },
    controlPlane: {
      regionId: "global",
      databaseBinding: "CONTROL_HYPERDRIVE",
      publicObjectStorageBinding: "PUBLIC_SKILL_BUNDLES",
      issuer: "https://app.skillplane.dev",
      oauthResource: "https://mcp.skillplane.dev/mcp",
    },
    cells: [
      {
        regionId: "in-south",
        databaseBinding: "CELL_IN_SOUTH_HYPERDRIVE",
        objectStorageBinding: "CELL_IN_SOUTH_BUNDLES",
        appServiceBinding: "CELL_IN_SOUTH_APP",
        mcpServiceBinding: "CELL_IN_SOUTH_MCP",
        datafnEndpoint: {
          httpUrl: "https://datafn-in-south.skillplane.dev/datafn",
          wsUrl: "wss://datafn-in-south.skillplane.dev/datafn",
          audience: "skillplane-datafn-in-south",
        },
        publiclyRoutable: false,
      },
      {
        regionId: "us-east",
        databaseBinding: "CELL_US_EAST_HYPERDRIVE",
        objectStorageBinding: "CELL_US_EAST_BUNDLES",
        appServiceBinding: "CELL_US_EAST_APP",
        mcpServiceBinding: "CELL_US_EAST_MCP",
        datafnEndpoint: {
          httpUrl: "https://datafn-us-east.skillplane.dev/datafn",
          wsUrl: "wss://datafn-us-east.skillplane.dev/datafn",
          audience: "skillplane-datafn-us-east",
        },
        publiclyRoutable: false,
      },
    ],
    routing: {
      activeKeyId: "current",
      verificationKeyIds: ["current"],
      assertionAudience: "skillplane-cell",
      assertionTtlSeconds: 20,
    },
  } as const;
}

function productionBindings(overrides: Partial<RuntimeBindings> = {}): RuntimeBindings {
  const environment = overrides.RUNTIME_ENV ?? "production";
  return {
    RUNTIME_ENV: "production",
    DATABASE_ADAPTER: "postgres",
    AUTH_MODE: "otp",
    EMAIL_PROVIDER: "cloudflare-email",
    HYPERDRIVE: {
      connectionString: "postgresql://fixture:fixture@database.invalid:5432/skillplane",
    },
    SKILL_BUNDLES: objectStorage,
    SEND_EMAIL: email,
    AUTHFN_SECRET: fixtureSecret,
    OAUTH_TOKEN_PEPPER: fixtureSecret,
    TURNSTILE_SECRET_KEY: fixtureSecret,
    TURNSTILE_ALLOWED_HOSTNAMES: "app.skillplane.dev,skillplane.dev",
    PUBLIC_TURNSTILE_SITE_KEY: "fixture-site-key",
    SKILLPLANE_OTP_FROM:
      environment === "production"
        ? "Skillplane <no-reply@auth.skillplane.dev>"
        : environment === "preview"
          ? "Skillplane Dev <no-reply@skillplane-auth.21n.dev>"
          : "Skillplane Dev <no-reply@auth-dev.skillplane.dev>",
    ...overrides,
  };
}

describe("parseRuntimeConfig", () => {
  it("separates the gateway signing secret from regional verification keys", () => {
    const common = {
      HYPERDRIVE: undefined,
      SKILL_BUNDLES: undefined,
      SKILLPLANE_TOPOLOGY: JSON.stringify(topology()),
      CONTROL_HYPERDRIVE: {
        connectionString:
          "postgresql://fixture:fixture@control.invalid:5432/skillplane",
      },
      PUBLIC_SKILL_BUNDLES: objectStorage,
      WORKSPACE_ROUTING_KEYS: JSON.stringify({ current: routingSecret }),
      DATAFN_DIRECT_ENABLED: "true",
      DATAFN_DIRECT_WORKSPACES: "workspace:canary",
    } satisfies Partial<RuntimeBindings>;
    const gateway = parseRuntimeConfig(
      productionBindings({
        ...common,
        SKILLPLANE_ROLE: "gateway",
        DATAFN_ROUTE_ACTIVE_KEY_ID: "ticket-1",
        DATAFN_ROUTE_PRIVATE_KEY_PEM:
          "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----",
        AUTHFN_PLACEMENT_SUBJECT_SECRET:
          "independent-placement-subject-secret-32-bytes",
      }),
      { authentication: "oauth-only" },
    );
    expect(gateway.directDatafn).toMatchObject({
      enabled: true,
      workspaceIds: ["workspace:canary"],
      activeKeyId: "ticket-1",
    });
    expect(gateway.directDatafn.publicKeys).toBeUndefined();

    const cell = parseRuntimeConfig(
      productionBindings({
        ...common,
        SKILLPLANE_ROLE: "cell",
        SKILLPLANE_REGION_ID: "in-south",
        CELL_IN_SOUTH_HYPERDRIVE: {
          connectionString:
            "postgresql://fixture:fixture@regional.invalid:5432/skillplane",
        },
        CELL_IN_SOUTH_BUNDLES: objectStorage,
        DATAFN_ROUTE_PUBLIC_KEYS: JSON.stringify({
          "ticket-1": "-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----",
        }),
      }),
      { authentication: "oauth-only" },
    );
    expect(cell.directDatafn.publicKeys).toHaveProperty("ticket-1");
    expect(cell.directDatafn.privateKey).toBeUndefined();
    expect(() =>
      parseRuntimeConfig(
        productionBindings({
          ...common,
          SKILLPLANE_ROLE: "gateway",
          DATAFN_ROUTE_ACTIVE_KEY_ID: "ticket-1",
          DATAFN_ROUTE_PRIVATE_KEY_PEM:
            "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----",
          OAUTH_TOKEN_PEPPER: "independent-oauth-pepper-32-bytes",
          AUTHFN_PLACEMENT_SUBJECT_SECRET: fixtureSecret,
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: "CONFIG_INVALID" }));
  });

  it("accepts a complete local Postgres and R2 runtime", () => {
    const config = parseRuntimeConfig({
      RUNTIME_ENV: "local",
      DATABASE_ADAPTER: "postgres",
      DATABASE_URL: "postgresql://skillplane:fixture@127.0.0.1:5432/skillplane",
      AUTH_MODE: "disabled",
      SKILL_BUNDLES: objectStorage,
    });

    expect(config.environment).toBe("local");
    expect(config.oauth).toMatchObject({
      issuer: "http://localhost:5700",
      resource: "http://127.0.0.1:5701/mcp",
    });
    expect(config.database.source).toBe("direct-postgres");
    expect(config.diagnostics).toEqual({
      environment: "local",
      database: "direct-postgres",
      objectStorage: "r2",
      email: "not-required-local",
      secretPresence: { authfn: false, turnstile: false, oauth: true },
    });
  });

  it("accepts local OTP only with the isolated development sender", () => {
    const config = parseRuntimeConfig({
      RUNTIME_ENV: "local",
      DATABASE_ADAPTER: "postgres",
      DATABASE_URL: "postgresql://skillplane:fixture@127.0.0.1:5432/skillplane",
      AUTH_MODE: "otp",
      EMAIL_PROVIDER: "cloudflare-email",
      SKILL_BUNDLES: objectStorage,
      SEND_EMAIL: email,
      AUTHFN_SECRET: fixtureSecret,
      TURNSTILE_SECRET_KEY: fixtureSecret,
      TURNSTILE_ALLOWED_HOSTNAMES: "localhost,127.0.0.1",
      PUBLIC_TURNSTILE_SITE_KEY: "fixture-site-key",
      SKILLPLANE_OTP_FROM: "Skillplane Local <no-reply@auth-dev.skillplane.dev>",
    });

    expect(config.email?.from).toBe(
      "Skillplane Local <no-reply@auth-dev.skillplane.dev>",
    );
    expect(config.environment).toBe("local");
  });

  it.each([
    "no-reply@auth.skillplane.dev",
    "Skillplane <no-reply@auth.skillplane.dev>",
    "Skillplane\r\n <no-reply@auth.skillplane.dev>",
  ])("accepts the configured production sender %j", (sender) => {
    const config = parseRuntimeConfig(
      productionBindings({ SKILLPLANE_OTP_FROM: sender }),
    );
    expect(config.email?.from).toBe(sender);
  });

  it("accepts distinct HTTPS OAuth endpoints for preview deployments", () => {
    const config = parseRuntimeConfig(
      productionBindings({
        RUNTIME_ENV: "preview",
        OAUTH_ISSUER: "https://skillplane-app.21n.dev/",
        OAUTH_RESOURCE: "https://skillplane-mcp.21n.dev/mcp",
        TURNSTILE_ALLOWED_HOSTNAMES: "skillplane-app.21n.dev",
      }),
    );

    expect(config.environment).toBe("preview");
    expect(config.oauth).toMatchObject({
      issuer: "https://skillplane-app.21n.dev",
      resource: "https://skillplane-mcp.21n.dev/mcp",
    });
  });

  it("uses the canonical preview OAuth defaults without explicit overrides", () => {
    const config = parseRuntimeConfig(
      productionBindings({
        RUNTIME_ENV: "preview",
        OAUTH_ISSUER: undefined,
        OAUTH_RESOURCE: undefined,
        TURNSTILE_ALLOWED_HOSTNAMES: "skillplane-app.21n.dev",
      }),
    );

    expect(config.oauth).toMatchObject({
      issuer: "https://skillplane-app.21n.dev",
      resource: "https://skillplane-mcp.21n.dev/mcp",
    });
  });

  it("rejects production sender identity in preview", () => {
    expect(() =>
      parseRuntimeConfig(
        productionBindings({
          RUNTIME_ENV: "preview",
          SKILLPLANE_OTP_FROM: "Skillplane <no-reply@auth.skillplane.dev>",
          TURNSTILE_ALLOWED_HOSTNAMES: "skillplane-app.21n.dev",
        }),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "PRODUCTION_BINDING_MISSING",
        fields: ["SKILLPLANE_OTP_FROM"],
      }),
    );
  });

  it("rejects development sender identity in production", () => {
    expect(() =>
      parseRuntimeConfig(
        productionBindings({
          SKILLPLANE_OTP_FROM: "Skillplane Dev <no-reply@skillplane-auth.21n.dev>",
        }),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "PRODUCTION_BINDING_MISSING",
        fields: ["SKILLPLANE_OTP_FROM"],
      }),
    );
  });

  it("rejects non-canonical OAuth endpoint paths", () => {
    expect(() =>
      parseRuntimeConfig({
        RUNTIME_ENV: "local",
        DATABASE_ADAPTER: "postgres",
        DATABASE_URL: "postgresql://skillplane:fixture@127.0.0.1:5432/skillplane",
        AUTH_MODE: "disabled",
        SKILL_BUNDLES: objectStorage,
        OAUTH_ISSUER: "https://app.local.skillplane.dev/prefix",
        OAUTH_RESOURCE: "https://mcp.local.skillplane.dev/mcp/extra",
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "CONFIG_INVALID",
        fields: ["OAUTH_ISSUER", "OAUTH_RESOURCE"],
      }),
    );
  });

  it("rejects non-production OAuth identities in production", () => {
    expect(() =>
      parseRuntimeConfig(
        productionBindings({
          OAUTH_ISSUER: "https://skillplane-app.21n.dev",
          OAUTH_RESOURCE: "https://skillplane-mcp.21n.dev/mcp",
        }),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "PRODUCTION_BINDING_MISSING",
        fields: ["OAUTH_ISSUER", "OAUTH_RESOURCE"],
      }),
    );
  });

  it("accepts complete production bindings without exposing secrets", () => {
    const config = parseRuntimeConfig(productionBindings());

    expect(config.environment).toBe("production");
    expect(config.database.source).toBe("hyperdrive");
    expect(JSON.stringify(config.diagnostics)).not.toContain(fixtureSecret);
    expect(JSON.stringify(config.diagnostics)).not.toContain("database.invalid");
  });

  it("accepts an OAuth-only production runtime without email or Turnstile", () => {
    const config = parseRuntimeConfig(
      productionBindings({
        EMAIL_PROVIDER: undefined,
        SEND_EMAIL: undefined,
        AUTHFN_SECRET: undefined,
        TURNSTILE_SECRET_KEY: undefined,
        TURNSTILE_ALLOWED_HOSTNAMES: undefined,
        PUBLIC_TURNSTILE_SITE_KEY: undefined,
        SKILLPLANE_OTP_FROM: undefined,
      }),
      { authentication: "oauth-only" },
    );

    expect(config.email).toBeNull();
    expect(config.auth).toBeNull();
    expect(config.diagnostics).toMatchObject({
      email: "not-required-oauth-only",
      secretPresence: { authfn: false, turnstile: false, oauth: true },
    });
  });

  it("uses explicit gateway bindings without legacy aliases", () => {
    const config = parseRuntimeConfig(
      productionBindings({
        HYPERDRIVE: undefined,
        SKILL_BUNDLES: undefined,
        SKILLPLANE_ROLE: "gateway",
        SKILLPLANE_TOPOLOGY: JSON.stringify(topology()),
        CONTROL_HYPERDRIVE: {
          connectionString:
            "postgresql://fixture:fixture@control.invalid:5432/skillplane",
        },
        PUBLIC_SKILL_BUNDLES: objectStorage,
        WORKSPACE_ROUTING_KEYS: JSON.stringify({ current: routingSecret }),
      }),
      { authentication: "oauth-only" },
    );

    expect(config.deployment).toMatchObject({ role: "gateway", regionId: null });
    expect(config.controlDatabase.connectionString).toContain("control.invalid");
    expect(config.regionalDatabase).toBeNull();
    expect(config.publicObjectStorage).toBe(objectStorage);
  });

  it("selects an explicit private regional cell without public storage", () => {
    const config = parseRuntimeConfig(
      productionBindings({
        HYPERDRIVE: undefined,
        SKILL_BUNDLES: undefined,
        SKILLPLANE_ROLE: "cell",
        SKILLPLANE_REGION_ID: "in-south",
        SKILLPLANE_TOPOLOGY: JSON.stringify(topology()),
        CONTROL_HYPERDRIVE: {
          connectionString:
            "postgresql://fixture:fixture@control.invalid:5432/skillplane",
        },
        CELL_IN_SOUTH_HYPERDRIVE: {
          connectionString:
            "postgresql://fixture:fixture@regional.invalid:5432/skillplane",
        },
        CELL_IN_SOUTH_BUNDLES: objectStorage,
        WORKSPACE_ROUTING_KEYS: JSON.stringify({ current: routingSecret }),
      }),
      { authentication: "oauth-only" },
    );

    expect(config.deployment).toMatchObject({
      role: "cell",
      regionId: "in-south",
    });
    expect(config.regionalDatabase?.connectionString).toContain("regional.invalid");
    expect(config.publicObjectStorage).toBeNull();
    expect(config.regionalObjectStorage).toBe(objectStorage);
  });

  it("requires a distinct production OAuth token pepper", () => {
    expect(() =>
      parseRuntimeConfig(productionBindings({ OAUTH_TOKEN_PEPPER: undefined })),
    ).toThrowError(
      expect.objectContaining({
        code: "PRODUCTION_BINDING_MISSING",
        fields: ["OAUTH_TOKEN_PEPPER"],
      }),
    );
  });

  it("rejects a production capture email provider", () => {
    expect(() =>
      parseRuntimeConfig(
        productionBindings({
          EMAIL_PROVIDER: "capture",
        }),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "PRODUCTION_ADAPTER_INVALID",
        fields: ["EMAIL_PROVIDER"],
      }),
    );
  });

  it("rejects a partially configured local authentication runtime", () => {
    expect(() =>
      parseRuntimeConfig({
        RUNTIME_ENV: "local",
        DATABASE_ADAPTER: "postgres",
        DATABASE_URL: "postgresql://skillplane:fixture@127.0.0.1:5432/skillplane",
        SKILL_BUNDLES: objectStorage,
        AUTH_MODE: "otp",
        EMAIL_PROVIDER: "cloudflare-email",
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "PRODUCTION_BINDING_MISSING",
        fields: expect.arrayContaining([
          "AUTHFN_SECRET",
          "PUBLIC_TURNSTILE_SITE_KEY",
          "SEND_EMAIL",
          "SKILLPLANE_OTP_FROM",
          "TURNSTILE_ALLOWED_HOSTNAMES",
          "TURNSTILE_SECRET_KEY",
        ]),
      }),
    );
  });

  it("does not infer local authentication from an unused email binding", () => {
    const config = parseRuntimeConfig({
      RUNTIME_ENV: "local",
      DATABASE_ADAPTER: "postgres",
      DATABASE_URL: "postgresql://skillplane:fixture@127.0.0.1:5432/skillplane",
      SKILL_BUNDLES: objectStorage,
      AUTH_MODE: "disabled",
      SEND_EMAIL: email,
    });

    expect(config.auth).toBeNull();
    expect(config.email).toBeNull();
  });

  it("requires an explicit authentication mode for the application", () => {
    expect(() =>
      parseRuntimeConfig({
        RUNTIME_ENV: "local",
        DATABASE_ADAPTER: "postgres",
        DATABASE_URL: "postgresql://skillplane:fixture@127.0.0.1:5432/skillplane",
        SKILL_BUNDLES: objectStorage,
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "CONFIG_INVALID",
        fields: ["AUTH_MODE"],
      }),
    );
  });

  it("prevents production authentication from being disabled", () => {
    expect(() =>
      parseRuntimeConfig(productionBindings({ AUTH_MODE: "disabled" })),
    ).toThrowError(
      expect.objectContaining({
        code: "PRODUCTION_ADAPTER_INVALID",
        fields: ["AUTH_MODE"],
      }),
    );
  });

  it("rejects an in-memory database adapter in every runtime", () => {
    expect(() =>
      parseRuntimeConfig({
        RUNTIME_ENV: "local",
        DATABASE_ADAPTER: "memory",
        DATABASE_URL: "postgresql://skillplane:fixture@127.0.0.1:5432/skillplane",
        AUTH_MODE: "disabled",
        SKILL_BUNDLES: objectStorage,
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "DATABASE_ADAPTER_INVALID",
        fields: ["DATABASE_ADAPTER"],
      }),
    );
  });

  it("rejects a production runtime without R2 before reading secrets", () => {
    expect(() =>
      parseRuntimeConfig(
        productionBindings({
          SKILL_BUNDLES: undefined,
        }),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "PRODUCTION_BINDING_MISSING",
        fields: ["SKILL_BUNDLES"],
      }),
    );
  });

  it("rejects direct production database URLs", () => {
    expect(() =>
      parseRuntimeConfig(
        productionBindings({
          DATABASE_URL: "postgresql://fixture:fixture@railway.invalid:5432/skillplane",
        }),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "CONFIG_INVALID",
        fields: ["DATABASE_URL"],
      }),
    );
  });

  it("redacts unexpected errors into a stable diagnostic", () => {
    expect(safeConfigDiagnostic(new Error("contains-sensitive-detail"))).toEqual({
      code: "CONFIG_UNKNOWN",
      fields: [],
    });
    expect(
      safeConfigDiagnostic(
        new ConfigError("CONFIG_INVALID", "private detail", ["RUNTIME_ENV"]),
      ),
    ).toEqual({
      code: "CONFIG_INVALID",
      fields: ["RUNTIME_ENV"],
    });
  });
});

describe("GitHub App secrets", () => {
  // Armor is assembled at runtime and the body is a readable placeholder, so no
  // committed literal looks like a key; the parser only checks the PEM shape.
  const armor = (edge: "BEGIN" | "END") => `-----${edge} RSA ` + "PRIVATE KEY-----";
  const pem = [armor("BEGIN"), "testkeybody", armor("END"), ""].join("\n");
  const valid = {
    GITHUB_APP_ID: "123456",
    GITHUB_APP_PRIVATE_KEY: pem,
    GITHUB_APP_WEBHOOK_SECRET: "w".repeat(40),
  };

  it("is optional so public Git sources work without an App", () => {
    expect(parseGitHubAppConfig({})).toBeNull();
    expect(parseGitHubAppConfig({ GITHUB_APP_ID: "" })).toBeNull();
  });

  it("parses the three Worker secrets and normalizes an escaped-newline key", () => {
    expect(
      parseGitHubAppConfig({
        ...valid,
        GITHUB_APP_PRIVATE_KEY: pem.replaceAll("\n", "\\n"),
      }),
    ).toEqual({
      appId: "123456",
      privateKeyPem: pem.trim(),
      webhookSecret: "w".repeat(40),
    });
  });

  it("rejects a partial or malformed set naming only the secret names", () => {
    for (const [bindings, fields] of [
      [
        { GITHUB_APP_ID: "123456" },
        ["GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_WEBHOOK_SECRET"],
      ],
      [{ ...valid, GITHUB_APP_ID: "12 34" }, ["GITHUB_APP_ID"]],
      [
        { ...valid, GITHUB_APP_PRIVATE_KEY: "ghs_not-a-key" },
        ["GITHUB_APP_PRIVATE_KEY"],
      ],
      [{ ...valid, GITHUB_APP_WEBHOOK_SECRET: "short" }, ["GITHUB_APP_WEBHOOK_SECRET"]],
    ] as const) {
      let error: unknown;
      try {
        parseGitHubAppConfig(bindings);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ConfigError);
      expect(safeConfigDiagnostic(error)).toEqual({ code: "CONFIG_INVALID", fields });
      expect(JSON.stringify(error) + String(error)).not.toMatch(
        /ghs_|testkeybody|w{40}/u,
      );
    }
  });

  it("is never declared as a var in a committed Wrangler configuration", () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const files = [
      "app/wrangler.jsonc",
      "app/wrangler.auth.jsonc",
      "mcp/wrangler.jsonc",
      "docs/wrangler.jsonc",
      "deployment/wrangler/app.development.json",
      "deployment/wrangler/mcp.development.json",
    ];
    for (const file of files) {
      const text = readFileSync(`${root}${file}`, "utf8");
      for (const name of Object.values(GITHUB_APP_SECRET_NAMES))
        expect(text, `${file} declares ${name}`).not.toContain(name);
    }
  });
});

describe("GitHub App installation settings", () => {
  const armor = (edge: "BEGIN" | "END") => `-----${edge} RSA ` + "PRIVATE KEY-----";
  const app = {
    GITHUB_APP_ID: "123456",
    GITHUB_APP_PRIVATE_KEY: [armor("BEGIN"), "testkeybody", armor("END"), ""].join(
      "\n",
    ),
    GITHUB_APP_WEBHOOK_SECRET: "w".repeat(40),
  };
  const install = {
    GITHUB_APP_SLUG: "skillplane-test",
    GITHUB_APP_CLIENT_ID: "Iv1.test-client-id",
    GITHUB_APP_CLIENT_SECRET: "test-client-secret-value",
  };
  const fields = (bindings: RuntimeBindings) => {
    try {
      parseGitHubAppInstallConfig(bindings);
    } catch (error) {
      return error instanceof ConfigError ? [...error.fields] : ["unexpected"];
    }
    return [];
  };

  it("is optional and defaults to GitHub's public hosts", () => {
    expect(parseGitHubAppInstallConfig(app)).toBeNull();
    expect(parseGitHubAppInstallConfig({ ...app, ...install })).toEqual({
      slug: "skillplane-test",
      clientId: "Iv1.test-client-id",
      clientSecret: "test-client-secret-value",
      apiBaseUrl: "https://api.github.com",
      webBaseUrl: "https://github.com",
    });
  });

  it("names partial, malformed or App-less settings", () => {
    expect(fields({ ...app, GITHUB_APP_SLUG: "skillplane-test" })).toEqual([
      "GITHUB_APP_CLIENT_ID",
      "GITHUB_APP_CLIENT_SECRET",
    ]);
    expect(fields({ ...app, ...install, GITHUB_APP_SLUG: "Not A Slug" })).toEqual([
      "GITHUB_APP_SLUG",
    ]);
    expect(fields(install)).toEqual(["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"]);
  });

  it("accepts fake GitHub hosts only in local runs", () => {
    const hosts = {
      GITHUB_API_URL: "http://127.0.0.1:9/api/",
      GITHUB_WEB_URL: "http://127.0.0.1:9",
    };
    expect(
      parseGitHubAppInstallConfig({
        ...app,
        ...install,
        ...hosts,
        RUNTIME_ENV: "local",
      }),
    ).toMatchObject({
      apiBaseUrl: "http://127.0.0.1:9/api",
      webBaseUrl: "http://127.0.0.1:9",
    });
    expect(fields({ ...app, ...install, ...hosts, RUNTIME_ENV: "production" })).toEqual(
      ["GITHUB_API_URL", "GITHUB_WEB_URL"],
    );
    // A query or fragment delimiter, even an empty one, would swallow paths.
    for (const suffix of ["?", "#", "?x=1", "#x"])
      expect(
        fields({
          ...app,
          ...install,
          GITHUB_API_URL: `http://127.0.0.1:9/api${suffix}`,
          GITHUB_WEB_URL: `http://127.0.0.1:9/${suffix}`,
          RUNTIME_ENV: "local",
        }),
        suffix,
      ).toEqual(["GITHUB_API_URL", "GITHUB_WEB_URL"]);
    // Credentials in either URL are refused (built here, never committed).
    for (const userinfo of [
      "test-user",
      ["test-user", "test-password"].join(":"),
      ":x",
    ])
      expect(
        fields({
          ...app,
          ...install,
          GITHUB_API_URL: `http://${userinfo}@127.0.0.1:9/api`,
          GITHUB_WEB_URL: `http://${userinfo}@127.0.0.1:9`,
          RUNTIME_ENV: "local",
        }),
        userinfo,
      ).toEqual(["GITHUB_API_URL", "GITHUB_WEB_URL"]);
  });
});

describe("emailSenderAddress", () => {
  it("reads a bare address or a display name with an angle-bracketed address", () => {
    expect(emailSenderAddress("no-reply@auth.skillplane.dev")).toBe(
      "no-reply@auth.skillplane.dev",
    );
    expect(emailSenderAddress("Skillplane <no-reply@auth.skillplane.dev>")).toBe(
      "no-reply@auth.skillplane.dev",
    );
    expect(emailSenderAddress("Skillplane\r\n <no-reply@auth.skillplane.dev>")).toBe(
      "no-reply@auth.skillplane.dev",
    );
    expect(emailSenderAddress("Skillplane<no-reply@auth.skillplane.dev>")).toBe(
      "no-reply@auth.skillplane.dev",
    );
    for (const refused of [
      "<no-reply@auth.skillplane.dev>",
      " <no-reply@auth.skillplane.dev>",
      "Skill<plane <no-reply@auth.skillplane.dev>",
      "Skillplane <no reply@auth.skillplane.dev>",
      "Skillplane <no-reply@auth.skillplane.dev",
      "no-reply@@auth.skillplane.dev",
      "Skill\nplane <no-reply@auth.skillplane.dev>",
      "Skill\r\nplane <no-reply@auth.skillplane.dev>",
    ])
      expect(emailSenderAddress(refused)).toBeUndefined();
  });

  it("refuses long adversarial senders quickly", () => {
    const started = performance.now();
    for (const value of [
      `${" ".repeat(50_000)}>`,
      `a${" ".repeat(50_000)}<`,
      `${"a ".repeat(50_000)}<x@y`,
    ])
      expect(emailSenderAddress(value)).toBeUndefined();
    expect(
      emailSenderAddress(`${"a".repeat(600)} <no-reply@auth.skillplane.dev>`),
    ).toBe(undefined);
    expect(performance.now() - started).toBeLessThan(250);
  });
});
