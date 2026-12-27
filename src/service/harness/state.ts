import { z } from "zod";
import { assistantMessageSchema, modelMessageSchema, modelToolCallSchema } from "./contracts";

const key = z.string().regex(/^[\w.-]{1,96}$/);
export const assignment = z.strictObject({
  id: key,
  document: key.optional(),
  assignee: z.enum(["parent", "reviewer"]).optional(),
  freshReviewer: z.boolean().optional(),
  description: z.string().trim().min(1),
  dependsOn: z.array(key),
  criteria: z.array(z.string().trim().min(1)).min(1),
});

export const planSchema = z.object({
  revision: z.int().positive(),
  goalVersion: z.int().positive(),
  goal: z.string().trim().min(1),
  stages: z
    .array(
      assignment.extend({
        status: z.enum(["pending", "completed", "partial"]),
        evidenceGoalVersion: z.int().positive().optional(),
        citations: z.array(z.string()).optional(),
        evidence: z.array(z.string()),
        gap: z.string().optional(),
      }),
    )
    .min(1),
});

export type Plan = z.infer<typeof planSchema>;

const operationSchema = z
  .object({
    operationId: z.uuid(),
    call: modelToolCallSchema,
    status: z.enum(["pending", "started", "done"]),
    result: z.string().optional(),
    attempts: z.int().nonnegative().default(0),
  })
  .refine((operation) => (operation.status === "done") === (operation.result !== undefined));

const decision = z.object({
  message: assistantMessageSchema,
  usage: z.record(z.string(), z.unknown()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  operations: z.array(operationSchema),
  inputSeq: z.int(),
  goalVersion: z.int(),
  superseded: z.boolean(),
  elapsedMs: z.int().nonnegative(),
});

export const runSchema = z.object({
  failed: z.boolean().default(false),
  previousCitations: z.array(z.string()).optional(),
  previousComparison: z.boolean().optional(),
  previousTurnFailed: z.boolean().default(false),
  previousTurnReviews: z
    .array(
      z.object({
        document: key,
        status: z.literal("completed"),
        evidenceRefs: z.array(z.string()).min(1),
      }),
    )
    .optional(),
  goalStart: z.int().nonnegative().optional(),
  turnStart: z.int().nonnegative().default(0),
  history: z.array(modelMessageSchema).default([]),
  plan: planSchema.optional(),
  goalVersion: z.int().positive().default(1),
  delegations: z
    .array(
      z.object({
        requestId: z.uuid(),
        callId: z.string().min(1),
        stageId: key,
        document: key,
        active: z.boolean(),
      }),
    )
    .default([]),
  evidence: z.record(z.string(), z.array(z.string())).default({}),
  journal: z.array(decision).default([]),
  retries: z.int().nonnegative().default(0),
  toolCount: z.int().nonnegative().default(0),
  startedAt: z.int().optional(),
  revisions: z.int().nonnegative().default(0),
  remainingSpend: z.number().nonnegative().optional(),
  reserved: z.number().nonnegative().default(0),
  delegatedStep: z.boolean().default(false),
  steps: z.int().nonnegative().default(0),
  error: z.string().optional(),
  awaitingDispatch: z.boolean().default(false),
});
export type RunState = z.infer<typeof runSchema>;

export function unsafeCallId(id: string) {
  return id === "prototype" || Object.hasOwn(Object.prototype, id);
}
export function reservedCall(state: RunState, id: string) {
  return (
    unsafeCallId(id) ||
    Object.hasOwn(state.evidence, id) ||
    state.delegations.some((entry) => entry.callId === id)
  );
}
