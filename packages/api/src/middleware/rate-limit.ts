import { createAtomicPostgresRateLimiter } from "@skillplane/db";
import type { MiddlewareHandler } from "hono";
import type { Pool } from "pg";
import type { ApiEnvironment } from "../context.js";
import { failure } from "../envelopes.js";

export function rateLimitRouteKey(path: string): string {
  if (path.startsWith("/api/v1/invitations/")) {
    return path.endsWith("/accept")
      ? "/api/v1/invitations/:token/accept"
      : "/api/v1/invitations/:token";
  }
  if (path.startsWith("/api/v1/me/oauth-connections/")) {
    // One bucket per caller, so guessing consent IDs cannot mint fresh buckets.
    return "/api/v1/me/oauth-connections/:consentId";
  }
  return path;
}

export function rateLimitMiddleware(limit = 240): MiddlewareHandler<ApiEnvironment> {
  const limiters = new WeakMap<
    Pool,
    ReturnType<typeof createAtomicPostgresRateLimiter>
  >();
  return async (context, next) => {
    const services = context.get("services");
    if (!services) {
      await next();
      return undefined;
    }
    if (
      services.deploymentRole === "cell" &&
      context.req.path.startsWith("/datafn/") &&
      context.req.header("x-datafn-route-ticket") !== undefined
    ) {
      // Public regional ingress already applies an IP DDoS limit. The private
      // DataFn server verifies the ticket and applies its workspace/actor limit.
      await next();
      return undefined;
    }
    const session = context.get("session");
    const servicePrincipal = context.get("servicePrincipal");
    const forwarded = context.req.header("cf-connecting-ip") ?? "unknown";
    const pool = services.controlDatabase.pool;
    let limiter = limiters.get(pool);
    if (!limiter) {
      limiter = createAtomicPostgresRateLimiter(pool, limit, 60);
      limiters.set(pool, limiter);
    }
    const decision = await limiter(
      `${rateLimitRouteKey(context.req.path)}:${session?.actorId ?? servicePrincipal?.actorId ?? forwarded}`,
    );
    context.header("x-ratelimit-remaining", String(decision.remaining));
    if (!decision.allowed) {
      context.header("retry-after", String(decision.retryAfterSeconds));
      return context.json(
        failure(context, "RATE_LIMITED", "Request rate limit exceeded"),
        429,
      );
    }
    await next();
    return undefined;
  };
}
