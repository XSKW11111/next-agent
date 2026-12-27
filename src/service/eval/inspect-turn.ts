import { z } from "zod";
import { metricsSchema, publicationDecision, summarizeMetrics } from "./trial-metrics";
import type { RunState } from "../harness/state";

// Provider tool names are untrusted, including on rejected decisions.
const visibleTools = new Set([
  "update_plan",
  "run_agent",
  "send_message",
  "wait_agent",
  "close_agent",
  "read_document",
  "check_source",
  "search_products",
  "claim_early_risers",
  "capture_handoff",
  "lookup_order",
]);

const usage = z.object({
  prompt_tokens: z.int().nonnegative(),
  completion_tokens: z.int().nonnegative(),
  cost: z.number().nonnegative().optional(),
});

export function sumKnown(values: readonly (number | null)[]) {
  return values.length && values.every((value) => value !== null)
    ? values.reduce((sum, value) => sum + value, 0)
    : null;
}

export function pairedCall(batch: RunState["journal"][number], index: number) {
  const call = batch.message.toolCalls[index];
  const operation = batch.operations[index];
  return operation?.status === "done" &&
    call?.id === operation.call.id &&
    call.name === operation.call.name &&
    call.arguments === operation.call.arguments;
}

// Compare the same tool and wire arguments within one decision chain. A
// customer's repeated request on a later turn starts a new chain.
export function inspectTurn(state: RunState) {
  let duplicateActions = 0;
  const seen = new Set<string>();
  const decisions = state.journal.map((batch) => {
    const parsed = usage.safeParse(batch.usage).data;
    const actions = batch.operations.map((operation, index) => {
      const key = JSON.stringify([batch.inputSeq, operation.call.name, operation.call.arguments]);
      if (operation.attempts > 0) {
        duplicateActions += operation.attempts - (seen.has(key) ? 0 : 1);
        seen.add(key);
      }
      return {
        name: visibleTools.has(operation.call.name) ? operation.call.name : "unknown",
        status: operation.status,
        attempts: operation.attempts,
        paired: pairedCall(batch, index),
      };
    });
    return {
      elapsedMs: batch.elapsedMs,
      superseded: batch.superseded,
      actions,
      tokens: parsed ? parsed.prompt_tokens + parsed.completion_tokens : null,
      costUsd: parsed?.cost ?? null,
    };
  });
  return {
    publication: publicationDecision(state),
    goalVersion: state.goalVersion,
    revision: state.plan?.revision,
    retries: state.retries,
    duplicateActions,
    tokens: state.retries ? null : sumKnown(decisions.map((row) => row.tokens)),
    costUsd: state.retries ? null : sumKnown(decisions.map((row) => row.costUsd)),
    decisions,
  };
}

export const trialSchema = z.strictObject({
  key: z.string().trim().min(1),
  metrics: metricsSchema.optional(),
  completed: z.boolean(),
  duplicateActions: z.int().nonnegative(),
  latencyMs: z.number().nonnegative().nullable(),
  tokens: z.int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
});
export type Trial = z.infer<typeof trialSchema>;

export function summarize(rows: readonly Trial[]) {
  function measure(field: "latencyMs" | "tokens" | "costUsd") {
    const values = rows.map((row) => row[field]).filter((value) => value !== null);
    return { total: sumKnown(values), known: values.length };
  }
  return {
    trials: rows.length,
    metrics: summarizeMetrics(rows),
    completed: rows.filter((row) => row.completed).length,
    duplicateActions: rows.reduce((sum, row) => sum + row.duplicateActions, 0),
    latencyMs: measure("latencyMs"),
    tokens: measure("tokens"),
    costUsd: measure("costUsd"),
  };
}

export function compareTrials(before: unknown, after: unknown) {
  const trials = z.array(trialSchema).min(1);
  const baseline = trials.parse(before),
    candidate = trials.parse(after);
  const keys = new Set(baseline.map((row) => row.key));
  if (
    keys.size !== baseline.length ||
    candidate.length !== baseline.length ||
    candidate.some((row) => !keys.delete(row.key))
  )
    throw Error("Expected identical unique case and trial keys");
  return { baseline: summarize(baseline), candidate: summarize(candidate) };
}
