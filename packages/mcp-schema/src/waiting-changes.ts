import { z } from "zod";
import { amendmentPolicyDecisionSchema } from "./amend.js";
import { callerDeclarationSchema } from "./caller.js";
import {
  nullableCursorSchema,
  skillSelectorSchema,
  slugSchema,
  stableIdSchema,
  timestampSchema,
} from "./common.js";
import { idempotencyKeySchema } from "./context-mutations.js";
import {
  skillCandidateDecisionOutputSchema,
  skillCandidateSchema,
} from "./skill-lifecycle.js";

const bumpSchema = z.enum(["patch", "minor", "major"]);

export const skillCandidatesWaitingInputSchema = z
  .object({
    workspaceId: stableIdSchema,
    limit: z.number().int().min(1).max(100).default(50),
    cursor: nullableCursorSchema,
    caller: callerDeclarationSchema,
  })
  .strict();

export const skillCandidatesWaitingOutputSchema = z
  .object({
    requestId: z.string().min(1).max(200),
    changes: z
      .array(
        z
          .object({
            reviewId: stableIdSchema,
            versionId: stableIdSchema,
            baseVersionId: stableIdSchema.nullable(),
            skill: z
              .object({ id: stableIdSchema, slug: slugSchema, name: z.string() })
              .strict(),
            summary: z.string().max(2_000),
            proposedBump: bumpSchema.nullable(),
            reason: amendmentPolicyDecisionSchema.shape.reason.nullable(),
            rule: z
              .object({
                source: z.enum(["skill", "workspace"]),
                index: z.number().int().nonnegative().nullable(),
              })
              .strict()
              .nullable(),
            maxBump: bumpSchema.nullable(),
            limit: z
              .object({
                scope: z.enum(["skill", "workspace"]),
                used: z.number().int().nonnegative(),
                allowed: z.number().int().positive(),
                resetsAt: timestampSchema,
              })
              .strict()
              .nullable(),
            sender: z
              .object({
                actorType: z.enum(["user", "service_principal", "system"]),
                actorId: stableIdSchema,
                agent: z.string().nullable(),
                name: z.string().nullable(),
              })
              .strict(),
            createdAt: timestampSchema,
            updatedAt: timestampSchema,
            reviewUrl: z.url(),
            canPublish: z.boolean(),
          })
          .strict(),
      )
      .max(100),
    total: z.number().int().nonnegative(),
    nextCursor: z.string().max(4_096).nullable(),
  })
  .strict();

export const skillCandidateWithdrawInputSchema = z
  .object({
    skill: skillSelectorSchema,
    reviewId: stableIdSchema,
    reason: z.string().trim().min(1).max(1_979),
    idempotencyKey: idempotencyKeySchema,
    caller: callerDeclarationSchema,
  })
  .strict();

export const skillCandidateWithdrawOutputSchema =
  skillCandidateDecisionOutputSchema.extend({
    result: skillCandidateSchema.extend({
      review: skillCandidateSchema.shape.review.extend({
        policyDecision: amendmentPolicyDecisionSchema.nullable(),
      }),
    }),
  });

export type SkillCandidatesWaitingInput = z.infer<
  typeof skillCandidatesWaitingInputSchema
>;
export type SkillCandidateWithdrawInput = z.infer<
  typeof skillCandidateWithdrawInputSchema
>;

export type SkillCandidateWithdrawOutput = z.infer<
  typeof skillCandidateWithdrawOutputSchema
>;
