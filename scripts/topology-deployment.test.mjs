import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import {
  createCloudflareTopologyConfigs,
  createTopologyParserLoader,
  readProductionTopology,
} from "./lib/topology-deployment.mjs";

const ids = {
  control: "1".repeat(32),
  inSouth: "2".repeat(32),
  usEast: "3".repeat(32),
};

describe("multi-cell Cloudflare topology adapter", () => {
  it("builds lazily before importing and caches the current parser", async () => {
    const calls = [];
    const expected = () => undefined;
    const load = createTopologyParserLoader({
      build: async () => {
        calls.push("build");
      },
      importParser: async () => {
        calls.push("import");
        return expected;
      },
    });

    assert.deepEqual(calls, []);
    assert.equal(await load(), expected);
    assert.equal(await load(), expected);
    assert.deepEqual(calls, ["build", "import"]);
  });

  it("generates canonical gateways and two private least-privilege cells", async () => {
    const configs = await createCloudflareTopologyConfigs({
      manifest: await readProductionTopology(),
      publicTurnstileSiteKey: "0x4AAAAAAAAAA-production-site-key",
      controlHyperdriveId: ids.control,
      publicBucketName: "skillplane-public-bundles",
      directDatafnEnabled: true,
      directDatafnWorkspaceIds: "workspace:canary",
      mcpVariables: { POSTHOG_HOST: "https://analytics.example.test" },
      cells: {
        "in-south": {
          hyperdriveId: ids.inSouth,
          bucketName: "skillplane-in-south-bundles",
        },
        "us-east": {
          hyperdriveId: ids.usEast,
          bucketName: "skillplane-us-east-bundles",
        },
      },
    });
    assert.equal(configs.gateway.app.routes[0].pattern, "app.skillplane.dev");
    assert.equal(configs.gateway.mcp.routes[0].pattern, "mcp.skillplane.dev");
    assert.deepEqual(Object.keys(configs.cells).sort(), ["in-south", "us-east"]);
    for (const [regionId, pair] of Object.entries(configs.cells)) {
      for (const [kind, worker] of Object.entries(pair)) {
        if (kind !== "projection") assert.equal(worker.send_email, undefined);
        if (kind === "datafn") {
          assert.equal(worker.routes[0].pattern, `datafn-${regionId}.skillplane.dev`);
          assert.deepEqual(worker.services, [
            { binding: "CELL_APP", service: pair.app.name },
          ]);
          assert.equal(worker.hyperdrive, undefined);
          assert.equal(worker.r2_buckets, undefined);
          assert.equal(worker.ratelimits[0].name, "DATAFN_EDGE_LIMIT");
          assert.equal(worker.vars.DATAFN_DIRECT_ENABLED, "true");
          continue;
        }
        assert.equal(worker.routes, undefined);
        assert.equal(worker.services, undefined);
        assert.equal(worker.workers_dev, false);
        assert.equal(worker.vars.SKILLPLANE_ROLE, "cell");
        assert.equal(worker.vars.SKILLPLANE_REGION_ID, regionId);
        assert.equal(
          worker.vars.DATAFN_DIRECT_ENABLED,
          kind === "app" ? "true" : undefined,
        );
        assert.equal(worker.hyperdrive.length, 2);
        assert.equal(worker.r2_buckets.length, kind === "projection" ? 2 : 1);
        if (kind === "projection") {
          assert.deepEqual(worker.send_email, [
            {
              name: "SEND_EMAIL",
              allowed_sender_addresses: ["no-reply@auth.skillplane.dev"],
              remote: true,
            },
          ]);
          assert.deepEqual(worker.triggers.crons, ["* * * * *"]);
        }
      }
    }
    for (const config of [
      configs.gateway.mcp,
      ...Object.values(configs.cells).map((cell) => cell.mcp),
    ]) {
      assert.equal(config.vars.POSTHOG_HOST, "https://analytics.example.test");
    }
    assert.equal(configs.gateway.app.vars.AUTH_MODE, "otp");
    assert.equal(configs.gateway.app.vars.DATAFN_DIRECT_WORKSPACES, "workspace:canary");
    assert.equal(configs.gateway.mcp.vars.DATAFN_DIRECT_ENABLED, undefined);
    assert.equal(configs.gateway.app.vars.EMAIL_PROVIDER, "cloudflare-email");
    assert.equal(configs.gateway.app.send_email[0].name, "SEND_EMAIL");
    assert.deepEqual(configs.gateway.mcp.compatibility_flags, ["nodejs_compat"]);
    assert.deepEqual(configs.gateway.app.compatibility_flags, ["nodejs_compat"]);
    for (const pair of Object.values(configs.cells)) {
      assert.deepEqual(pair.mcp.compatibility_flags, ["nodejs_compat"]);
      assert.deepEqual(pair.app.compatibility_flags, ["nodejs_compat"]);
      assert.deepEqual(pair.projection.compatibility_flags, ["nodejs_compat"]);
    }
  });

  it("removes query strings from the app request logs", async () => {
    const configs = await createCloudflareTopologyConfigs({
      manifest: await readProductionTopology(),
      publicTurnstileSiteKey: "0x4AAAAAAAAAA-production-site-key",
      controlHyperdriveId: ids.control,
      publicBucketName: "skillplane-public-bundles",
      cells: {
        "in-south": {
          hyperdriveId: ids.inSouth,
          bucketName: "skillplane-in-south-bundles",
        },
        "us-east": {
          hyperdriveId: ids.usEast,
          bucketName: "skillplane-us-east-bundles",
        },
      },
    });
    const development = JSON.parse(
      await readFile("deployment/wrangler/app.development.json", "utf8"),
    );
    for (const { observability } of [
      configs.gateway.app,
      ...Object.values(configs.cells).map((cell) => cell.app),
      development,
    ]) {
      assert.equal(observability.enabled, true);
      assert.equal(observability.redact_query_string, true);
    }
  });

  it("rejects bucket reuse across public and regional storage", async () => {
    const manifest = await readProductionTopology();
    await assert.rejects(
      async () =>
        createCloudflareTopologyConfigs({
          manifest,
          publicTurnstileSiteKey: "0x4AAAAAAAAAA-production-site-key",
          controlHyperdriveId: ids.control,
          publicBucketName: "skillplane-public-bundles",
          cells: {
            "in-south": {
              hyperdriveId: ids.inSouth,
              bucketName: "skillplane-public-bundles",
            },
            "us-east": {
              hyperdriveId: ids.usEast,
              bucketName: "skillplane-us-east-bundles",
            },
          },
        }),
      /must be distinct/u,
    );
  });

  it("rejects one custom-domain host assigned to separate app and MCP Workers", async () => {
    const manifest = await readProductionTopology();
    manifest.public.appAuthority = "https://gateway-preview.skillplane.dev";
    manifest.public.mcpResource = "https://gateway-preview.skillplane.dev/mcp";
    manifest.controlPlane.issuer = manifest.public.appAuthority;
    manifest.controlPlane.oauthResource = manifest.public.mcpResource;

    await assert.rejects(
      createCloudflareTopologyConfigs({
        manifest,
        runtimeEnvironment: "preview",
        publicTurnstileSiteKey: "0x4AAAAAAAAAA-preview-site-key",
        controlHyperdriveId: ids.control,
        publicBucketName: "skillplane-public-bundles",
        cells: {
          "in-south": {
            hyperdriveId: ids.inSouth,
            bucketName: "skillplane-in-south-bundles",
          },
          "us-east": {
            hyperdriveId: ids.usEast,
            bucketName: "skillplane-us-east-bundles",
          },
        },
      }),
      /cannot be assigned to both app gateway and MCP gateway/u,
    );
  });

  it("rejects ports before emitting Cloudflare custom domains", async () => {
    for (const owner of ["app", "mcp", "datafn"]) {
      const manifest = await readProductionTopology();
      if (owner === "app") {
        manifest.public.appAuthority = "https://app-preview.skillplane.dev:8443";
        manifest.controlPlane.issuer = manifest.public.appAuthority;
      } else if (owner === "mcp") {
        manifest.public.mcpResource = "https://mcp-preview.skillplane.dev:8443/mcp";
        manifest.controlPlane.oauthResource = manifest.public.mcpResource;
      } else {
        manifest.cells[0].datafnEndpoint = {
          httpUrl: "https://datafn-shared.skillplane.dev:8443/datafn",
          wsUrl: "wss://datafn-shared.skillplane.dev:8443/datafn",
          audience: "skillplane-datafn-in",
        };
        manifest.cells[1].datafnEndpoint = {
          httpUrl: "https://datafn-shared.skillplane.dev:9443/datafn",
          wsUrl: "wss://datafn-shared.skillplane.dev:9443/datafn",
          audience: "skillplane-datafn-us",
        };
      }

      await assert.rejects(
        createCloudflareTopologyConfigs({
          manifest,
          runtimeEnvironment: "preview",
          publicTurnstileSiteKey: "0x4AAAAAAAAAA-preview-site-key",
          controlHyperdriveId: ids.control,
          publicBucketName: "skillplane-public-bundles",
          cells: {
            "in-south": {
              hyperdriveId: ids.inSouth,
              bucketName: "skillplane-in-south-bundles",
            },
            "us-east": {
              hyperdriveId: ids.usEast,
              bucketName: "skillplane-us-east-bundles",
            },
          },
        }),
        /custom domain must not include a port/u,
        owner,
      );
    }
  });

  it("rejects an empty direct-routing workspace list", async () => {
    await assert.rejects(
      createCloudflareTopologyConfigs({
        manifest: await readProductionTopology(),
        publicTurnstileSiteKey: "0x4AAAAAAAAAA-production-site-key",
        controlHyperdriveId: ids.control,
        publicBucketName: "skillplane-public-bundles",
        directDatafnEnabled: true,
        directDatafnWorkspaceIds: " ,  , ",
        cells: {
          "in-south": {
            hyperdriveId: ids.inSouth,
            bucketName: "skillplane-in-south-bundles",
          },
          "us-east": {
            hyperdriveId: ids.usEast,
            bucketName: "skillplane-us-east-bundles",
          },
        },
      }),
      /Direct DataFn needs workspace IDs/u,
    );
  });
});

async function productionRenderOptions() {
  const manifest = await readProductionTopology();
  const cells = Object.fromEntries(
    manifest.cells.map((cell, index) => [
      cell.regionId,
      {
        hyperdriveId: String(index + 2).repeat(32),
        bucketName: `test-${cell.regionId}-bundles`,
      },
    ]),
  );
  return {
    manifest,
    cells,
    controlHyperdriveId: ids.control,
    publicBucketName: "test-public-bundles",
    publicTurnstileSiteKey: "test-only-site-key",
    postHogProjectToken: "",
    write: false,
  };
}

it("leaves both review notice defaults unset in development and production", async () => {
  const { renderDevelopmentTopologyConfigs } =
    await import("./render-development-topology-config.mjs");
  const { readDevelopmentTopology } = await import("./lib/topology-deployment.mjs");
  const development = await readDevelopmentTopology();
  const options = await productionRenderOptions();
  const production = await createCloudflareTopologyConfigs(options);
  const preview = await renderDevelopmentTopologyConfigs({
    ...options,
    manifest: development,
    cells: Object.fromEntries(
      development.cells.map(({ regionId }, index) => [
        regionId,
        {
          hyperdriveId: String(index + 2).repeat(32),
          bucketName: `skillplane-${regionId}-test-bundles`,
        },
      ]),
    ),
  });
  for (const worker of [
    ...Object.values(production.gateway),
    ...Object.values(production.cells).flatMap(Object.values),
    ...preview.outputs.map(({ config }) => config),
  ]) {
    assert.equal(worker.vars.REVIEW_NOTICE_DEFAULT, undefined);
    assert.equal(worker.vars.REVIEW_NOTICE_DEFAULT_SINCE, undefined);
  }
});

it("reports bucket identities and build metadata on every generated Worker", async (t) => {
  const { renderTopologyDeploymentConfigs } =
    await import("./render-topology-config.mjs");
  const options = await productionRenderOptions();
  const tag = "skillplane-cloudflare-v0.0.0-test";
  const originalTag = process.env.SKILLPLANE_RELEASE_TAG;
  t.after(() => {
    if (originalTag === undefined) delete process.env.SKILLPLANE_RELEASE_TAG;
    else process.env.SKILLPLANE_RELEASE_TAG = originalTag;
  });
  process.env.SKILLPLANE_RELEASE_TAG = tag;
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const rendered = await renderTopologyDeploymentConfigs({
    ...options,
    postHogProjectToken: "",
  });
  assert.equal(rendered.buckets.public, "test-public-bundles");
  assert.deepEqual(
    rendered.buckets.cells,
    Object.fromEntries(
      Object.entries(options.cells).map(([region, cell]) => [region, cell.bucketName]),
    ),
  );
  const builtAt = rendered.outputs[0].config.vars.SKILLPLANE_BUILT_AT;
  assert.equal(new Date(builtAt).toISOString(), builtAt);
  for (const output of rendered.outputs) {
    assert.equal(output.config.vars.SKILLPLANE_RELEASE_TAG, tag);
    assert.equal(output.config.vars.SKILLPLANE_SOURCE_COMMIT, commit);
    assert.equal(output.config.vars.SKILLPLANE_BUILT_AT, builtAt);
    const names = (output.config.r2_buckets ?? [])
      .map((binding) => binding.bucket_name)
      .sort();
    const expected = output.id.startsWith("gateway:")
      ? [rendered.buckets.public]
      : output.kind === "datafn"
        ? []
        : output.kind === "projection"
          ? [rendered.buckets.public, rendered.buckets.cells[output.regionId]]
          : [rendered.buckets.cells[output.regionId]];
    assert.deepEqual(names, expected.sort());
  }
});

const projectToken = `phc_${"t".repeat(32)}`;
for (const { name, settings, appHost, mcpHost } of [
  {
    name: "without analytics when the project token is empty",
    settings: {
      postHogProjectToken: "",
      publicPostHogHost: "test-unused-app-host",
      postHogHost: "test-unused-mcp-host",
    },
    appHost: undefined,
    mcpHost: undefined,
  },
  {
    name: "with the US analytics default for both Workers",
    settings: {
      postHogProjectToken: projectToken,
      publicPostHogHost: "",
      postHogHost: "",
    },
    appHost: "https://us.i.posthog.com",
    mcpHost: "https://us.i.posthog.com",
  },
  {
    name: "with the configured app and MCP analytics origins",
    settings: {
      postHogProjectToken: projectToken,
      publicPostHogHost: "https://app-analytics.example.test",
      postHogHost: "https://mcp-analytics.example.test",
    },
    appHost: "https://app-analytics.example.test",
    mcpHost: "https://mcp-analytics.example.test",
  },
]) {
  it(`renders production ${name}`, async () => {
    const { renderTopologyDeploymentConfigs } =
      await import("./render-topology-config.mjs");
    const rendered = await renderTopologyDeploymentConfigs({
      ...(await productionRenderOptions()),
      ...settings,
    });
    const app = rendered.outputs.find(({ id }) => id === "gateway:app");
    assert.equal(
      app.config.vars.PUBLIC_POSTHOG_KEY,
      appHost ? projectToken : undefined,
    );
    assert.equal(app.config.vars.PUBLIC_POSTHOG_HOST, appHost);
    for (const output of rendered.outputs) {
      assert.equal(
        output.config.vars.POSTHOG_HOST,
        ["app", "mcp"].includes(output.kind) ? mcpHost : undefined,
      );
    }
  });
}

it("rejects a nonempty invalid analytics project token", async () => {
  const { renderTopologyDeploymentConfigs } =
    await import("./render-topology-config.mjs");
  const options = await productionRenderOptions();
  await assert.rejects(
    renderTopologyDeploymentConfigs({
      ...options,
      postHogProjectToken: "test-invalid-token",
    }),
    /POSTHOG_PROJECT_TOKEN must be a valid PostHog project token/u,
  );
});

it("uses the legacy control Hyperdrive ID when the primary binding is blank", async (t) => {
  const primary = process.env.CLOUDFLARE_CONTROL_HYPERDRIVE_ID;
  const legacy = process.env.CLOUDFLARE_HYPERDRIVE_ID;
  t.after(() => {
    if (primary === undefined) delete process.env.CLOUDFLARE_CONTROL_HYPERDRIVE_ID;
    else process.env.CLOUDFLARE_CONTROL_HYPERDRIVE_ID = primary;
    if (legacy === undefined) delete process.env.CLOUDFLARE_HYPERDRIVE_ID;
    else process.env.CLOUDFLARE_HYPERDRIVE_ID = legacy;
  });
  const { renderTopologyDeploymentConfigs } =
    await import("./render-topology-config.mjs");
  const { controlHyperdriveId, ...options } = await productionRenderOptions();
  process.env.CLOUDFLARE_CONTROL_HYPERDRIVE_ID = "";
  process.env.CLOUDFLARE_HYPERDRIVE_ID = controlHyperdriveId;

  const { outputs } = await renderTopologyDeploymentConfigs(options);
  const gateway = outputs.find(({ id }) => id === "gateway:app");
  assert.ok(gateway.config.hyperdrive.some(({ id }) => id === controlHyperdriveId));
});

it("documents production Hyperdrive and optional analytics bindings", async () => {
  const guide = await readFile(
    new URL("../docs/content/docs/guides/self-hosting.mdx", import.meta.url),
    "utf8",
  );
  assert.match(guide, /Cloudflare Hyperdrive/u);
  assert.match(guide, /Disable query caching/u);
  assert.match(guide, /### Optional PostHog analytics/u);
  for (const name of [
    "CLOUDFLARE_CONTROL_HYPERDRIVE_ID",
    "CLOUDFLARE_HYPERDRIVE_ID",
    "SKILLPLANE_CELL_IN_SOUTH_HYPERDRIVE_ID",
    "POSTHOG_PROJECT_TOKEN",
    "PUBLIC_POSTHOG_KEY",
    "PUBLIC_POSTHOG_HOST",
    "POSTHOG_HOST",
  ]) {
    assert.ok(guide.includes(`\`${name}\``), `Self-hosting guide must cover ${name}`);
  }
});
