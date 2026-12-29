import {
  authFnMultiRegionEnvironment,
  type MultiRegionPluginRuntimeConfig,
} from "@authfn/multi-region";
import {
  authfn,
  createAuthFnPlacementContextIssuer,
  type AuthFnDeliveryProvider,
  type AuthFnEvent,
  type AuthFnPlacementBoundAuthContext,
  type AuthFnServer,
  type AuthFnSession,
} from "authfn";
import type { AuthFnIdentityPlacementDirectoryAdapter } from "@authfn/multi-region";
import {
  authenticateApiKey,
  createApiKey,
  revokeApiKeyById,
} from "authfn/core/api-keys";
import type { DatabaseClient } from "@skillplane/db";
import { SERVICE_PRINCIPAL_SCOPES } from "@skillplane/domain";
import { createAuthApplication } from "./app.js";
import type { OtpRateLimiter } from "./rate-limit.js";
import { AUTH_COOKIE_CONFIG } from "./session.js";
import type { TurnstileVerifier } from "./turnstile.js";
import {
  copyOAuthEventsBeforeDeletion,
  withEventsCopiedBeforeErasure,
} from "./oauth-audit.js";
import { createOtpPolicyHook } from "./otp-policy.js";
import {
  SERVICE_PRINCIPAL_API_KEY_PREFIX,
  skillplaneAuthPlugins,
} from "./plugin-composition.js";
import {
  createOAuthRuntime,
  createSkillplaneOAuth,
  handleOAuthRequest,
  OAUTH_SCOPES,
  type OAuthRuntime,
  type SkillplaneOAuthConfig,
} from "./oauth.js";

export interface SafeAuthEvent {
  readonly type: string;
  readonly requestId: string;
  readonly outcome?: string;
  readonly actorId?: string;
  readonly sessionId?: string;
  readonly clientId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface CreateSkillplaneAuthServerInput {
  readonly database: DatabaseClient;
  readonly delivery?: AuthFnDeliveryProvider;
  readonly rateLimiter?: OtpRateLimiter;
  readonly turnstile?: TurnstileVerifier;
  readonly codeGenerator?: () => string;
  readonly now?: () => Date;
  readonly emit?: (event: SafeAuthEvent) => Promise<void> | void;
  readonly oauth: SkillplaneOAuthConfig;
  /**
   * AuthFn routing stays provider-neutral. Skillplane's default is one global
   * identity authority; a canonical gateway can supply the same contract when
   * the control plane is deployed separately from its public edge.
   */
  readonly multiRegion?: MultiRegionPluginRuntimeConfig;
  readonly placementContext?: {
    readonly subjectSecret: string;
    readonly directory: AuthFnIdentityPlacementDirectoryAdapter;
    readonly identityKeyForUserId: (userId: string) => Promise<string> | string;
    readonly regionId: string;
  };
}

export interface SkillplaneAuthServer {
  readonly authfn: AuthFnServer;
  readonly provider: AuthFnServer["provider"];
  readonly oauth: OAuthRuntime;
  /** Trusted server-side AuthFn context; never expose this on an AuthFn route. */
  derivePlacementContext?(request: Request): Promise<AuthFnPlacementBoundAuthContext>;
  readonly apiKeys: {
    create(input: {
      readonly ownerUserId: string;
      readonly name: string;
      readonly scopes: readonly string[];
      readonly metadata: Readonly<Record<string, unknown>>;
      readonly expiresAt: Date | null;
      readonly requestId: string;
    }): Promise<{ readonly keyId: string; readonly secret: string }>;
    authenticate(secret: string): Promise<AuthFnSession | null>;
    revoke(input: {
      readonly keyId: string;
      readonly actorId: string;
      readonly requestId: string;
    }): Promise<void>;
  };
  handle(request: Request): Promise<Response>;
  getSchema(): ReturnType<AuthFnServer["getSchema"]>;
}

function scopesByOwner(scopes: Iterable<string>): Record<string, string[]> {
  const owners: Record<string, string[]> = {};
  for (const scope of scopes) {
    const separator = scope.indexOf(":");
    (owners[scope.slice(0, separator)] ??= []).push(scope.slice(separator + 1));
  }
  return owners;
}

const apiKeyScopes = scopesByOwner(SERVICE_PRINCIPAL_SCOPES);
/** OAuth clients can also ask for scopes that service principals never get. */
const declaredScopes = scopesByOwner(
  new Set<string>([
    ...SERVICE_PRINCIPAL_SCOPES.filter((scope) => scope !== "skills:policy"),
    ...OAUTH_SCOPES,
  ]),
);

function safeEvent(event: AuthFnEvent): SafeAuthEvent {
  return {
    type: event.type,
    requestId: event.requestId,
    ...(event.outcome ? { outcome: event.outcome } : {}),
    ...(event.actorId ? { actorId: event.actorId } : {}),
    ...(event.sessionId ? { sessionId: event.sessionId } : {}),
  };
}

function defaultEmit(event: SafeAuthEvent): void {
  console.info(JSON.stringify({ component: "auth", ...event }));
}

export function createSkillplaneAuthServer(
  input: CreateSkillplaneAuthServerInput,
): SkillplaneAuthServer {
  const emit = input.emit ?? defaultEmit;
  const apiKeyConfig = {
    database: input.database.adapter,
    namespace: "authfn",
    scopes: apiKeyScopes,
  } as const;
  const oauthRuntime = withEventsCopiedBeforeErasure(
    createOAuthRuntime({
      database: input.database,
      config: input.oauth,
      ...(input.now ? { now: input.now } : {}),
      emit,
    }),
  );
  const oauth = createSkillplaneOAuth(oauthRuntime, (request) =>
    authfnServer.router.handle(request),
  );
  const plugins = skillplaneAuthPlugins(oauth.consentPlugin);
  const declaration = authfn({
    namespace: "authfn",
    basePath: "/auth",
    plugins,
    scopes: declaredScopes,
    cookie: AUTH_COOKIE_CONFIG,
    accountLinking: {
      otpSignUpExistingUser: true,
    },
    openApi: {
      title: "Skillplane Auth API",
      version: "1.0.0",
    },
  });
  const multiRegion =
    input.multiRegion ??
    ({
      regions: [
        {
          regionId: "global",
          authority: input.oauth.issuer,
          issuer: input.oauth.issuer,
          baseUrl: input.oauth.issuer,
        },
      ],
      defaultRegionId: "global",
      routing: {
        mode: "direct",
        publicAuthority: input.oauth.issuer,
        canonicalCookie: AUTH_COOKIE_CONFIG,
        canonicalOAuth: { resource: input.oauth.resource },
      },
    } satisfies MultiRegionPluginRuntimeConfig);
  const serverConfig = {
    database: oauthRuntime.store.database,
    environment: authFnMultiRegionEnvironment(multiRegion),
    pluginRuntime: {
      emailOtp: {
        delivery:
          input.delivery ??
          ({
            send() {
              return Promise.reject(new Error("AUTHFN_EMAIL_DELIVERY_UNAVAILABLE"));
            },
          } satisfies AuthFnDeliveryProvider),
        ...(input.codeGenerator ? { codeGenerator: input.codeGenerator } : {}),
        ...(input.now ? { now: input.now } : {}),
        challengeTtlSeconds: 10 * 60,
        maxAttempts: 5,
      },
      apiKey: {
        ...(input.now ? { now: input.now } : {}),
      },
      oauthProvider: oauth.providerRuntime,
    },
    hooks: {
      beforeChallengeSend: createOtpPolicyHook(input),
      beforeAccountDelete: (_context, { userId }) =>
        copyOAuthEventsBeforeDeletion(oauthRuntime, userId as string),
    },
    observability: {
      events: (event) => emit(safeEvent(event)),
    },
  } satisfies Parameters<typeof declaration.createServer>[0];
  const authfnServer = declaration.createServer(serverConfig);
  const placementContext = input.placementContext
    ? createAuthFnPlacementContextIssuer({
        config: {
          ...declaration.config,
          plugins: [...declaration.config.plugins],
          database: serverConfig.database,
          environment: serverConfig.environment,
          pluginRuntime: serverConfig.pluginRuntime,
          hooks: serverConfig.hooks,
        },
        regionId: input.placementContext.regionId,
        subjectSecret: input.placementContext.subjectSecret,
        audiences: ["skillplane-datafn"],
        publicAuthority: input.oauth.issuer,
        placementDirectory: input.placementContext.directory,
        identityKeyForUserId: input.placementContext.identityKeyForUserId,
        includeUserId: true,
        ttlSeconds: 60,
      })
    : null;
  const app = createAuthApplication({ authfn: authfnServer });
  return {
    authfn: authfnServer,
    provider: authfnServer.provider,
    oauth: oauthRuntime,
    ...(placementContext
      ? {
          derivePlacementContext: (request: Request) =>
            placementContext.derive(request),
        }
      : {}),
    apiKeys: {
      async create(options) {
        const created = await createApiKey(
          apiKeyConfig,
          {
            // Service credentials have no user owner.
            userId: null,
            name: options.name,
            scopes: [...options.scopes],
            metadata: { ...options.metadata },
            ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
          },
          {
            ...(input.now ? { now: input.now } : {}),
            secretPrefix: SERVICE_PRINCIPAL_API_KEY_PREFIX,
          },
        );
        try {
          await emit({
            type: "authfn.api_key.created",
            requestId: options.requestId,
            outcome: "created",
            actorId: options.ownerUserId,
          });
        } catch {
          console.error(
            JSON.stringify({
              component: "auth",
              event: "authfn.api_key.created.emit_failed",
              requestId: options.requestId,
              actorId: options.ownerUserId,
              keyId: created.keyId,
            }),
          );
        }
        return { keyId: created.keyId, secret: created.secret };
      },
      authenticate: (secret) =>
        authenticateApiKey(apiKeyConfig, secret, {
          ...(input.now ? { now: input.now } : {}),
        }),
      async revoke(options) {
        await revokeApiKeyById(apiKeyConfig, options.keyId, {
          ...(input.now ? { now: input.now } : {}),
        });
        await emit({
          type: "authfn.api_key.revoked",
          requestId: options.requestId,
          outcome: "revoked",
          actorId: options.actorId,
        });
      },
    },
    handle: (request) =>
      handleOAuthRequest(oauthRuntime, request, authfnServer.router, async (accepted) =>
        app.fetch(accepted),
      ),
    getSchema: () => authfnServer.getSchema(),
  };
}
