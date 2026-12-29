import { z } from "zod";
import { assistantMessageSchema, modelMessageSchema, modelToolCallSchema } from "./contracts";

const key = z.string().regex(/^[\w.-]{1,96}$/);
export const baseAssignment = z.strictObject({
  id: key,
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
      baseAssignment.extend({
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

export const pendingActionSchema = z.strictObject({
  kind: z.string().trim().min(1),
  id: z.uuid(),
  originTurnId: z.uuid(),
  goalVersion: z.int().positive(),
  sessionId: z.uuid(),
});

export const delegation = z.strictObject({
  requestId: z.uuid(),
  callId: z.string().min(1),
  stageId: key,
  independent: z.literal(true).optional(),
  active: z.boolean(),
});

export const runSchema = z.strictObject({
  pendingAction: pendingActionSchema.optional(),
  publication: z.strictObject({
    kind: z.enum(["accepted", "corrected", "fallback"]),
    reason: z.string(),
  }).optional(),
  failed: z.boolean().default(false),
  previousTurnFailed: z.boolean().default(false),
  goalStart: z.int().nonnegative().optional(),
  turnStart: z.int().nonnegative().default(0),
  workspaceBinding: z.string().optional(),
  pendingPreview: z.object({ toolCallId: z.string(), data: z.base64().max(700000) }).optional(),
  history: z.array(modelMessageSchema).default([]),
  plan: planSchema.optional(),
  goalVersion: z.int().positive().default(1),
  delegations: z.array(delegation).default([]),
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
