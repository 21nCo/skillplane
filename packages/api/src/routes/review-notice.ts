import {
  AuthorizationError,
  DomainError,
  WorkspaceReviewNoticeService,
  authorize,
} from "@skillplane/domain";
import type { Context, Hono } from "hono";
import type { ApiEnvironment } from "../context.js";
import { success } from "../envelopes.js";
import {
  readJsonObject,
  requireIdempotencyKey,
  routingEpoch,
  workspaceUser,
} from "./shared.js";

function noticeService(context: Context<ApiEnvironment>) {
  const services = context.get("services");
  if (!services) {
    throw new DomainError("AUTHENTICATION_REQUIRED", "Authentication is required", 401);
  }
  return new WorkspaceReviewNoticeService(
    services.database.pool,
    services.skillService.idempotency,
    services.controlDatabase.pool,
  );
}

export function registerReviewNoticeRoutes(app: Hono<ApiEnvironment>): void {
  const path = "/api/v1/workspaces/:workspaceId/review-notice";
  app.get(path, async (context) => {
    const principal = await workspaceUser(context);
    const notice = await noticeService(context).get({ principal });
    context.header("Cache-Control", "private, no-store");
    return context.json(success(context, { notice }));
  });
  app.put(path, async (context) => {
    const principal = await workspaceUser(context);
    authorize(principal, "skills:publish");
    if (principal.role !== "admin" && principal.role !== "owner") {
      throw new AuthorizationError();
    }
    const body = await readJsonObject(context);
    if (
      Object.keys(body).some((key) => key !== "notice" && key !== "expectedUpdatedAt")
    ) {
      throw new DomainError(
        "REVIEW_NOTICE_INVALID",
        "The request contains an unsupported field",
        400,
      );
    }
    const { notice, expectedUpdatedAt } = body;
    const stored = await noticeService(context).put({
      principal,
      notice,
      expectedUpdatedAt,
      idempotencyKey: requireIdempotencyKey(context),
      requestId: context.get("requestId"),
      fencingEpoch: routingEpoch(context),
    });
    context.header("Cache-Control", "private, no-store");
    return context.json(success(context, { notice: stored }));
  });
}
