import { z } from "zod";
import type { ModelMessage } from "../../harness/contracts";
import type { HistoryPolicy } from "../../harness/context";
import { runSchema, type RunState } from "./state";
import { documentId, parseArguments } from "./documents";
import { citedRecords, reviewCompletions } from "./plan";

const recordRead = z.strictObject({ document: documentId });

function currentHistory(state: RunState) {
  const { goalStart } = state;
  if (goalStart === undefined) return state.history;
  // Call IDs can recur after steering. Preserve a prior read only when its
  // own record was cited before the goal changed.
  const retained = state.plan?.stages.filter((stage) => stage.citations?.length) ?? [];
  let omitExchange = false;
  return state.history.filter((message, index) => {
    if (index < state.turnStart || index >= goalStart) return true;
    if (message.role === "system") return false;
    if (message.role === "runtime")
      return !z.object({ kind: z.literal("child.result") }).safeParse(parseArguments(message.content)).success;
    if (message.role === "assistant") {
      omitExchange = message.toolCalls.some((call) => {
        if (call.name !== "read_document") return ["run_agent", "send_message", "wait_agent"].includes(call.name);
        const read = recordRead.safeParse(parseArguments(call.arguments));
        return !read.success || !retained.some((stage) =>
          stage.evidence.includes(call.id) && stage.citations?.includes(read.data.document + "#1"),
        );
      });
      return !omitExchange;
    }
    return message.role !== "tool" || !omitExchange;
  });
}

const completedReview = z.object({
  kind: z.literal("child.result"),
  outcome: z.literal("completed"),
  document: z.string(),
  requestId: z.uuid(),
  childId: z.uuid(),
  callId: z.string(),
});

function reviewReceipts(previous: RunState): ModelMessage[] {
  if (previous.failed) return [];
  const cited = new Set(previous.plan?.stages.flatMap((stage) => stage.evidence));
  return previous.history.slice(previous.turnStart).flatMap((message) => {
    if (message.role !== "runtime") return [];
    const review = completedReview.safeParse(parseArguments(message.content));
    if (!review.success || !cited.has(review.data.callId)) return [];
    const { requestId, childId, document, callId } = review.data;
    const active = previous.delegations.some((grant) =>
      grant.active && grant.requestId === requestId && grant.callId === callId && grant.document === document,
    );
    if (!active || !previous.evidence[callId]?.length) return [];
    return [{ role: "runtime", content: JSON.stringify({ kind: "review.source", document, requestId, childId, callId }) }];
  });
}

export function pendingResolution(state: RunState) {
  if (!state.plan || state.plan.goalVersion !== state.goalVersion || state.history.at(-1)?.role !== "system")
    return;
  const stages = state.plan.stages.filter((stage) => stage.status === "pending");
  const resolutions = reviewCompletions(state);
  if (resolutions.length === stages.length) return resolutions[0];
}

export const pilotHistory: HistoryPolicy = {
  checkpoint: runSchema,
  visible(state: RunState) {
    const history = currentHistory(state);
    if (!state.plan || state.plan.goalVersion !== state.goalVersion ||
        (!state.plan.stages.every((stage) => stage.status === "completed") && !pendingResolution(state))) return history;
    // Prose attached to a call may speculate about evidence still in flight.
    // Keep the exchange intact for synthesis and leave the journal untouched.
    return history.map((message, index) =>
      index >= state.turnStart && message.role === "assistant" && message.toolCalls.length
        ? { ...message, content: "" }
        : message,
    );
  },
  carry(previous: RunState, state: RunState) {
    if (previous.failed) {
      // Only consumed, successful reviews have evidence under an active grant.
      // Preserve their status for summaries without transferring the grant.
      state.previousTurnReviews = [];
      for (const grant of previous.delegations) {
        const evidenceRefs = previous.evidence[grant.callId];
        if (grant.active && evidenceRefs?.length)
          state.previousTurnReviews.push({ document: grant.document, status: "completed", evidenceRefs });
      }
    } else if (previous.delegations.length) {
      const references = citedRecords(previous);
      state.previousCitations = [...references];
      const plan = previous.plan;
      state.previousComparison = !!plan && plan.goalVersion === previous.goalVersion &&
        references.size >= 2 && new Set(plan.stages.map((stage) => stage.document)).size === references.size &&
        /\bcompar(?:e|ing|ison)\b/i.test(plan.goal) &&
        plan.stages.every((stage) => stage.status === "completed" &&
          documentId.safeParse(stage.document).success && references.has(stage.document + "#1")) &&
        !previous.journal.some((batch) => batch.operations.some(({ call }) => call.name === "request_handoff"));
    }
    return reviewReceipts(previous);
  },
  reset(state: RunState) {
    state.previousCitations = undefined;
    state.previousComparison = undefined;
  },
  snapshot: (state: RunState) => ({ previousTurnReviews: state.previousTurnReviews }),
  failure(state: RunState) {
    const reviews = state.previousTurnReviews?.flatMap((review) => review.evidenceRefs) ?? [];
    const failureSummary = reviews.length
      ? "The overall task failed. Independent review completed for " + reviews.join(", ") + ". No final answer was produced."
      : "The overall task failed. No final answer was produced.";
    return "The preceding turn failed. For a summary of that turn, return only this verified status verbatim: " +
      JSON.stringify(failureSummary) +
      " For other requests, use fresh evidence for new claims and retain confirmed handoff receipts.";
  },
};
