import { WorkspaceAccessError } from "@skillplane/domain";
import type { Hono } from "hono";
import type { ApiEnvironment } from "../context.js";
import { success } from "../envelopes.js";
import { publicReviewDetail } from "./reviews.js";
import {
  readJsonObject,
  requireIdempotencyKey,
  routingEpoch,
  workspaceUser,
} from "./shared.js";

export function registerWaitingChangeRoutes(app: Hono<ApiEnvironment>): void {
  const path = "/api/v1/workspaces/:workspaceId/waiting-changes";
  app.get(path, async (context) => {
    const services = context.get("services");
    if (!services) throw new WorkspaceAccessError();
    const principal = await workspaceUser(context);
    const limit = context.req.query("limit");
    const result = await services.amendmentReviewService.listWaiting({
      principal,
      ...(limit === undefined ? {} : { limit: Number(limit) }),
      cursor: context.req.query("cursor") ?? null,
    });
    context.header("Cache-Control", "private, no-store");
    return context.json(success(context, result));
  });

  app.post(`${path}/:reviewId/withdraw`, async (context) => {
    const services = context.get("services");
    if (!services) throw new WorkspaceAccessError();
    const principal = await workspaceUser(context);
    const body = await readJsonObject(context);
    const detail = await services.amendmentReviewService.withdraw({
      principal,
      reviewId: context.req.param("reviewId"),
      reason: body.reason,
      idempotencyKey: requireIdempotencyKey(context),
      requestId: context.get("requestId"),
      fencingEpoch: routingEpoch(context),
    });
    context.header("Cache-Control", "private, no-store");
    return context.json(success(context, publicReviewDetail(detail)));
  });
}
