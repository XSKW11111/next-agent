import { z } from "zod";

export const handoffDetails = z.strictObject({
  order: z.literal("DEMO-1"),
  refundCents: z.int().min(0).max(10000),
});

export const approvalCard = handoffDetails.extend({
  operationId: z.uuid(),
  turnId: z.uuid(),
  goalVersion: z.int().positive(),
  expiresAt: z.iso.datetime(),
});

export const approvalDecision = approvalCard.extend({ decision: z.enum(["approve", "decline"]) });
export const approvalOutcome = z.enum(["confirmed", "declined", "expired", "revoked", "unresolved"]);
export const approvalResult = approvalCard.extend({ outcome: approvalOutcome });
export const handoffReceipt = approvalResult.extend({ kind: z.literal("handoff.result") });

export function description(details: z.infer<typeof handoffDetails>) {
  const refund =
    details.refundCents > 0
      ? " and a simulated USD " + (details.refundCents / 100).toFixed(2) + " refund"
      : "";
  return "Synthetic support handoff for " + details.order + refund;
}
