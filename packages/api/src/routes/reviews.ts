import { DomainError } from "@skillplane/domain";
import type {
  AmendmentReviewDetail,
  AmendmentReviewRecord,
  AmendmentReviewStatus,
} from "@skillplane/domain";
import type { Hono } from "hono";
import type { ApiEnvironment } from "../context.js";
import { success } from "../envelopes.js";
import {
  optionalIdFilter,
  readJsonObject,
  publicSkillVersion,
  requirePrincipal,
  requireIdempotencyKey,
  routingEpoch,
} from "./shared.js";

function publicReview(review: AmendmentReviewRecord) {
  return {
    id: review.id,
    workspaceId: review.workspaceId,
    skillId: review.skillId,
    proposedVersionId: review.proposedVersionId,
    status: review.status,
    decisionReason: review.decisionReason,
    policyDecision: review.policyDecision,
    requestedByActorType: review.requestedByActorType,
    requestedByActorId: review.requestedByActorId,
    requestedByAgent: review.requestedByAgent,
    requestedByModel: review.requestedByModel,
    requestedForUserId: review.requestedForUserId,
    reviewedByActorType: review.reviewedByActorType,
    reviewedByActorId: review.reviewedByActorId,
    reviewedByUserId: review.reviewedByUserId,
    reviewedAt: review.reviewedAt,
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
  };
}

export function publicReviewDetail(detail: AmendmentReviewDetail) {
  return {
    review: publicReview(detail.review),
    candidate: publicSkillVersion(detail.candidate),
  };
}

function reviewStatus(value: string | undefined): AmendmentReviewStatus | "all" {
  const normalized = value ?? "all";
  if (!["all", "pending", "approved", "rejected", "superseded"].includes(normalized)) {
    throw new DomainError("VALIDATION_FAILED", "Review status is invalid", 400);
  }
  return normalized as AmendmentReviewStatus | "all";
}

export function registerReviewRoutes(app: Hono<ApiEnvironment>): void {
  app.get("/api/v1/skills/:skillId/candidates", async (context) => {
    const services = context.get("services");
    if (!services) {
      throw new DomainError(
        "AUTHENTICATION_REQUIRED",
        "Authentication is required",
        401,
      );
    }
    const principal = requirePrincipal(context);
    const reviews = await services.amendmentReviewService.list({
      skillId: context.req.param("skillId"),
      principal,
      status: reviewStatus(context.req.query("status")),
      ...optionalIdFilter(context, "proposedVersionId"),
    });
    context.header("Cache-Control", "private, no-store");
    return context.json(success(context, { reviews: reviews.map(publicReviewDetail) }));
  });

  app.get("/api/v1/skills/:skillId/candidates/:reviewId", async (context) => {
    const services = context.get("services");
    if (!services) {
      throw new DomainError(
        "AUTHENTICATION_REQUIRED",
        "Authentication is required",
        401,
      );
    }
    const principal = requirePrincipal(context);
    const detail = await services.amendmentReviewService.get({
      skillId: context.req.param("skillId"),
      reviewId: context.req.param("reviewId"),
      principal,
    });
    context.header("Cache-Control", "private, no-store");
    return context.json(success(context, publicReviewDetail(detail)));
  });

  for (const decision of ["approve", "reject"] as const) {
    app.post(
      `/api/v1/skills/:skillId/reviews/:reviewId/${decision}`,
      async (context) => {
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
        const detail = await services.amendmentReviewService[decision]({
          skillId: context.req.param("skillId"),
          reviewId: context.req.param("reviewId"),
          principal,
          reason: body.reason,
          idempotencyKey: requireIdempotencyKey(context),
          requestId: context.get("requestId"),
          fencingEpoch: routingEpoch(context),
        });
        context.header("Cache-Control", "private, no-store");
        return context.json(success(context, publicReviewDetail(detail)));
      },
    );
  }
}
