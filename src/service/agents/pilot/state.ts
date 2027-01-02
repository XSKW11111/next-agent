import { z } from "zod";
import { baseAssignment, delegation, planSchema, runSchema as baseRun } from "../../harness/state";

const key = baseAssignment.shape.id;
const scope = {
  document: key.optional(),
  assignee: z.enum(["parent", "reviewer"]).optional(),
  freshReviewer: z.boolean().optional(),
};

export const assignment = baseAssignment.extend(scope);
const plan = planSchema.extend({
  stages: z.array(planSchema.shape.stages.element.extend(scope)).min(1),
});

export const runSchema = baseRun.extend({
  plan: plan.optional(),
  delegations: z.array(delegation.extend({ document: key })).default([]),
  previousCitations: z.array(z.string()).optional(),
  previousComparison: z.boolean().optional(),
  previousTurnReviews: z.array(z.object({
    document: key,
    status: z.literal("completed"),
    evidenceRefs: z.array(z.string()).min(1),
  })).optional(),
});

export type RunState = z.infer<typeof runSchema>;
export type Plan = z.infer<typeof plan>;
