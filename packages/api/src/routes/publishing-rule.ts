import {
  DomainError,
  WorkspacePublishingRuleService,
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

function apiServices(context: Context<ApiEnvironment>) {
  const services = context.get("services");
  if (!services) {
    throw new DomainError("AUTHENTICATION_REQUIRED", "Authentication is required", 401);
  }
  return services;
}

function ruleService(context: Context<ApiEnvironment>) {
  const services = apiServices(context);
  return new WorkspacePublishingRuleService(
    services.database.pool,
    services.skillService.idempotency,
    services.controlDatabase.pool,
  );
}

export function registerPublishingRuleRoutes(app: Hono<ApiEnvironment>): void {
  const path = "/api/v1/workspaces/:workspaceId/publishing-rule";
  app.get(path, async (context) => {
    const principal = await workspaceUser(context);
    const rule = await ruleService(context).get({ principal });
    context.header("Cache-Control", "private, no-store");
    return context.json(success(context, { rule }));
  });
  app.get(`${path}/skills`, async (context) => {
    const principal = await workspaceUser(context);
    const { view, limit, cursor } = context.req.query();
    const page = await ruleService(context).listSkills({
      principal,
      cursorSecret: apiServices(context).tenancySecret,
      ...(view !== undefined ? { view } : {}),
      ...(limit !== undefined ? { limit: Number(limit) } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    });
    context.header("Cache-Control", "private, no-store");
    return context.json(success(context, page));
  });
  app.put(path, async (context) => {
    const principal = await workspaceUser(context);
    authorize(principal, "skills:publish");
    const body = await readJsonObject(context);
    const fields = ["rule", "expectedUpdatedAt", "expectedAffectedSkillIds"];
    if (Object.keys(body).some((key) => !fields.includes(key))) {
      throw new DomainError(
        "PUBLISHING_RULE_INVALID",
        "The request contains an unsupported field",
        400,
      );
    }
    const { rule, expectedUpdatedAt, expectedAffectedSkillIds } = body;
    if (
      expectedAffectedSkillIds !== undefined &&
      (!Array.isArray(expectedAffectedSkillIds) ||
        !expectedAffectedSkillIds.every((id): id is string => typeof id === "string"))
    ) {
      throw new DomainError(
        "PUBLISHING_RULE_INVALID",
        "expectedAffectedSkillIds must be an array of skill IDs",
        400,
      );
    }
    if (expectedUpdatedAt !== null && typeof expectedUpdatedAt !== "string") {
      throw new DomainError(
        "PUBLISHING_RULE_INVALID",
        "expectedUpdatedAt must be a timestamp or null",
        400,
        {
          field: "expectedUpdatedAt",
        },
      );
    }
    const stored = await ruleService(context).put({
      principal,
      rule,
      expectedUpdatedAt,
      ...(expectedAffectedSkillIds !== undefined ? { expectedAffectedSkillIds } : {}),
      idempotencyKey: requireIdempotencyKey(context),
      requestId: context.get("requestId"),
      fencingEpoch: routingEpoch(context),
    });
    context.header("Cache-Control", "private, no-store");
    return context.json(success(context, { rule: stored }));
  });
}
