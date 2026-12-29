import { amendmentResultSummary, DomainError } from "@skillplane/domain";
import type { Hono } from "hono";
import type { ApiEnvironment } from "../context.js";
import { success } from "../envelopes.js";
import { publicReviewDetail } from "./reviews.js";
import {
  readJsonObject,
  requirePrincipal,
  requireIdempotencyKey,
  routingEpoch,
} from "./shared.js";

export function registerAmendmentRoutes(app: Hono<ApiEnvironment>): void {
  app.post("/api/v1/skills/:skillId/amendments", async (context) => {
    const services = context.get("services");
    if (!services) {
      throw new DomainError(
        "AUTHENTICATION_REQUIRED",
        "Authentication is required",
        401,
      );
    }
    const principal = requirePrincipal(context);
    const body = await readJsonObject(context);
    const result = await services.amendmentService.amend({
      skillId: context.req.param("skillId"),
      principal,
      baseVersionId: typeof body.baseVersionId === "string" ? body.baseVersionId : "",
      proposedBump: body.proposedBump,
      changes: body.changes,
      learning: body.learning,
      caller: body.caller,
      includeResult: body.includeResult,
      idempotencyKey: requireIdempotencyKey(context),
      requestId: context.get("requestId"),
      fencingEpoch: routingEpoch(context),
    });
    context.header("Cache-Control", "private, no-store");
    return context.json(
      success(context, {
        ...publicReviewDetail(result),
        policyDecision: result.policyDecision,
        autoPublished: result.autoPublished,
        ...(body.includeResult === true
          ? { result: amendmentResultSummary(result) }
          : {}),
      }),
      201,
    );
  });

  app.get("/api/v1/skills/:skillId/amendment-policy", async (context) => {
    const services = context.get("services");
    if (!services) {
      throw new DomainError(
        "AUTHENTICATION_REQUIRED",
        "Authentication is required",
        401,
      );
    }
    const principal = requirePrincipal(context);
    const result = await services.amendmentPolicyService.get({
      skillId: context.req.param("skillId"),
      principal,
      includeEffective: context.req.query("includeEffective") === "true",
    });
    context.header("Cache-Control", "private, no-store");
    return context.json(success(context, result));
  });

  app.put("/api/v1/skills/:skillId/amendment-policy", async (context) => {
    const services = context.get("services");
    if (!services) {
      throw new DomainError(
        "AUTHENTICATION_REQUIRED",
        "Authentication is required",
        401,
      );
    }
    const principal = requirePrincipal(context);
    const body = await readJsonObject(context);
    const { policy } = await services.amendmentPolicyService.update({
      skillId: context.req.param("skillId"),
      principal,
      policy: body.policy,
      expectedPolicy: body.expectedPolicy,
      expectedUpdatedAt: body.expectedUpdatedAt,
      idempotencyKey: requireIdempotencyKey(context),
      requestId: context.get("requestId"),
      fencingEpoch: routingEpoch(context),
    });
    context.header("Cache-Control", "private, no-store");
    return context.json(success(context, { policy }));
  });
}
