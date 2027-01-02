import { z } from "zod";
import type { RunState } from "../harness/state";

const reasons = z.enum([
  "validated", "unsafe_sentence", "unverified_claim", "missing_offer", "missing_contact",
  "unverified_receipt", "service_unavailable", "declined", "rejected_action", "application", "unchanged", "handoff_receipt", "unknown",
]);

export function publicationDecision(state: RunState) {
  if (!state.publication) return null;
  const { kind, reason } = state.publication;
  return { kind, reason: reasons.safeParse(reason).data ?? "unknown" };
}

const count = z.int().nonnegative();
const check = z.boolean().nullable();
const turn = z.strictObject({
  model: z.strictObject({ decisions: count, requested: check }),
  context: z.strictObject({
    requests: count, activeInput: count, priorExchange: check, offered: check,
    exchanges: count, feedback: count,
  }),
  execution: z.strictObject({
    calls: count, paired: count, invocations: count, verified: count, expectedReceipt: check,
  }),
  control: z.strictObject({
    terminal: z.enum(["completed", "failed", "missing", "multiple"]),
    unoffered: count, blocked: count,
    retries: count, rejectedDrafts: count, rejectedCalls: count,
  }),
  publication: z.strictObject({
    changed: check,
    kind: z.enum(["accepted", "corrected", "fallback"]).nullable(),
    reason: reasons.nullable(),
  }),
});

export const metricsSchema = z.strictObject({ draftPassed: check, turns: z.array(turn).min(1) });
export type TurnMetrics = z.infer<typeof turn>;

function score(values: readonly (boolean | null)[]) {
  return {
    passed: values.filter((value) => value === true).length,
    known: values.filter((value) => value !== null).length,
  };
}

export function summarizeMetrics(
  rows: readonly { metrics?: z.infer<typeof metricsSchema>; completed: boolean }[],
) {
  const trials = rows.flatMap(({ metrics, completed }) => metrics ? [{ ...metrics, completed }] : []);
  const turns = trials.flatMap((row) => row.turns);
  const total = (read: (turn: TurnMetrics) => number) => turns.reduce((sum, row) => sum + read(row), 0);
  const decisions = turns.flatMap(({ publication }) => publication.kind ? [publication] : []);
  const byReason: Partial<Record<z.infer<typeof reasons>, number>> = {};
  for (const { reason } of decisions) {
    if (reason) byReason[reason] = (byReason[reason] ?? 0) + 1;
  }
  return {
    measuredTrials: trials.length,
    turns: turns.length,
    model: {
      decisions: total((row) => row.model.decisions),
      draftGrade: score(trials.map((row) => row.draftPassed)),
      requested: score(turns.map((row) => row.model.requested)),
    },
    context: {
      activeInput: { passed: total((row) => row.context.activeInput), known: total((row) => row.context.requests) },
      offered: score(turns.map((row) => row.context.offered)),
      priorExchange: score(turns.map((row) => row.context.priorExchange)),
      feedback: { passed: total((row) => row.context.feedback), known: total((row) => row.context.exchanges) },
    },
    execution: {
      paired: { passed: total((row) => row.execution.paired), known: total((row) => row.execution.calls) },
      verified: { passed: total((row) => row.execution.verified), known: total((row) => row.execution.invocations) },
      expectedReceipt: score(turns.map((row) => row.execution.expectedReceipt)),
    },
    control: {
      completed: score(turns.map((row) => row.control.terminal === "completed")),
      blockedUnoffered: { passed: total((row) => row.control.blocked), known: total((row) => row.control.unoffered) },
      retries: total((row) => row.control.retries),
      rejectedDrafts: total((row) => row.control.rejectedDrafts),
      rejectedCalls: total((row) => row.control.rejectedCalls),
    },
    publication: {
      publishedGrade: score(trials.map((row) => row.completed)),
      changed: {
        count: turns.filter((row) => row.publication.changed).length,
        known: turns.filter((row) => row.publication.changed !== null).length,
      },
      known: decisions.length,
      accepted: decisions.filter((row) => row.kind === "accepted").length,
      corrected: decisions.filter((row) => row.kind === "corrected").length,
      fallback: decisions.filter((row) => row.kind === "fallback").length,
      byReason,
    },
  };
}
