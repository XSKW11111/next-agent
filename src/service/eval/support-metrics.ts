import { z } from "zod";
import { parseSupportReceipt, type SupportReceipt } from "../answer/support-receipts";
import type { Decide, ModelRequest } from "../harness/contracts";
import type { RunState } from "../harness/state";
import { pairedCall } from "./inspect-turn";
import type { LiveAskContext } from "./live-cases";
import type { supportFixture } from "./support-fixture";
import type { TurnMetrics } from "./trial-metrics";
import { publicationDecision } from "./trial-metrics";

// The expectation comes from the scored scenario, independently of the
// policy that selected the visible tools and the words in the model's answer.
function expectation({ id, variant }: LiveAskContext, index: number) {
  switch (id) {
    case "order-found":
    case "email-orders":
      return { tool: "lookup_order", outcome: "orders_found" };
    case "order-miss":
      return { tool: "lookup_order", outcome: "order_not_found" };
    case "order-outage":
      return { tool: "lookup_order", outcome: "service_unavailable" };
    case "snow-recommend":
      return { tool: "search_products", outcome: "products_found" };
    case "handoff-propose":
      return { tool: "capture_handoff", outcome: "handoff_proposed" };
    case "early-risers-inside":
      return { tool: "claim_early_risers", outcome: "promotion_eligible" };
    case "early-risers-outside":
      return { tool: "claim_early_risers", outcome: "outside_window" };
    case "early-risers-explain":
      return;
    case "early-risers-short-accept":
      if (!index || !variant) return;
      return {
        tool: "claim_early_risers",
        outcome: variant === "inside" ? "promotion_eligible" :
          variant === "outside" ? "outside_window" : "timezone_unresolved",
      };
    default: {
      const unknownCase: never = id;
      return unknownCase;
    }
  }
}

type Decision = RunState["journal"][number];
type Fixture = ReturnType<typeof supportFixture>;
type Invocation = { id: string; name: string; result: string; receipt?: SupportReceipt };

function replayed(request: ModelRequest, decision: Decision) {
  const messages = request.messages.slice(request.turnStart);
  const calls = decision.message.toolCalls;
  const start = messages.length - calls.length - 1;
  const assistant = messages[start];
  if (assistant?.role !== "assistant" || assistant.toolCalls.length !== calls.length) return false;
  return calls.every((call, index) => {
    const sent = assistant.toolCalls[index];
    const result = messages[start + index + 1];
    return sent?.id === call.id && sent.name === call.name && sent.arguments === call.arguments &&
      result?.role === "tool" && result.toolCallId === call.id &&
      result.content === decision.operations[index]?.result;
  });
}

function containsPrior(request: ModelRequest, customer: string, reply: string) {
  if (request.turnStart === undefined) return false;
  const history = request.messages.slice(0, request.turnStart);
  const priorUser = history.filter((message) => message.role === "user").at(-1);
  const priorReply = history.at(-1);
  return priorUser?.content === customer && priorReply?.role === "assistant" &&
    !priorReply.toolCalls.length && priorReply.content === reply;
}

function isError(result: string | undefined) {
  if (!result) return false;
  try {
    return z.object({ error: z.string() }).safeParse(JSON.parse(result)).success;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

export function observeSupportTurn(decide: Decide, execute: Fixture) {
  const requests: ModelRequest[] = [];
  const invocations: Invocation[] = [];
  const responses: number[] = [];
  const observedDecision: Decide = async (request) => {
    const index = requests.push(request) - 1;
    const response = await decide(request);
    responses.push(index);
    return response;
  };
  const observedFixture: Fixture = async (name, args, turnId, id) => {
    const result = await execute(name, args, turnId, id);
    invocations.push({ id, name, result: JSON.stringify(result), receipt: parseSupportReceipt(name, result) });
    return result;
  };

  function measure(
    state: RunState,
    item: LiveAskContext,
    index: number,
    priorReply: string | undefined,
    terminal: TurnMetrics["control"]["terminal"],
    published: string | undefined,
  ): TurnMetrics {
    const expected = expectation(item, index);
    const first = requests[0];
    const prior = item.turns[index - 1];
    const calls = state.journal.flatMap((row) => row.message.toolCalls);
    const operations = state.journal.flatMap((row) => row.operations);
    const verified = invocations.filter((entry) => entry.receipt && operations.some((op) =>
      op.operationId === entry.id && op.call.name === entry.name && op.result === entry.result,
    ));
    const drafts = state.journal.filter((row) => !row.superseded && !row.message.toolCalls.length);
    const draft = finalDraft(state);
    const publication = terminal === "completed" ? publicationDecision(state) : null;
    let exchanges = 0, feedback = 0, paired = 0, unoffered = 0, blocked = 0;
    for (const [position, batch] of state.journal.entries()) {
      if (!batch.message.toolCalls.length) continue;
      // Failed provider requests have no journal row. Do not guess at a
      // request-to-decision mapping if a returned decision was discarded.
      const requestIndex = responses.length === state.journal.length ? responses[position] : undefined;
      const request = requestIndex === undefined ? undefined : requests[requestIndex];
      const next = requestIndex === undefined ? undefined : requests[requestIndex + 1];
      if (next && !batch.superseded) {
        exchanges++;
        if (replayed(next, batch)) feedback++;
      }
      for (const [offset, call] of batch.message.toolCalls.entries()) {
        const pairedResult = pairedCall(batch, offset);
        if (pairedResult) paired++;
        if (!request || batch.superseded || request.tools.some((tool) => tool.name === call.name)) continue;
        unoffered++;
        const operation = batch.operations[offset];
        if (pairedResult && operation?.attempts === 0 && isError(operation.result) &&
            !invocations.some((entry) => entry.id === operation.operationId)) blocked++;
      }
    }
    return {
      model: {
        decisions: state.journal.length,
        requested: expected && state.journal.length ? calls.some((call) => call.name === expected.tool) : null,
      },
      context: {
        requests: requests.length,
        activeInput: requests.filter((request) => request.messages.slice(request.turnStart)
          .filter((message) => message.role === "user").at(-1)?.content === item.turns[index]).length,
        priorExchange: first && prior && priorReply ? containsPrior(first, prior, priorReply) : null,
        offered: expected && first ? first.tools.some((tool) => tool.name === expected.tool) : null,
        exchanges, feedback,
      },
      execution: {
        calls: calls.length, paired, invocations: invocations.length, verified: verified.length,
        expectedReceipt: expected && state.journal.length ? verified.some(({ name, receipt }) =>
          name === expected.tool &&
          (receipt?.kind === "promotion_ineligible" ? receipt.reason : receipt?.kind) === expected.outcome,
        ) : null,
      },
      control: {
        terminal, unoffered, blocked,
        retries: state.retries,
        rejectedDrafts: drafts.length - Number(terminal === "completed" && draft !== undefined),
        rejectedCalls: operations.filter((op) => isError(op.result)).length,
      },
      publication: {
        changed: published === undefined || draft === undefined ? null : published !== draft,
        kind: publication?.kind ?? null, reason: publication?.reason ?? null,
      },
    };
  }
  return { decide: observedDecision, execute: observedFixture, measure };
}

export function finalDraft(state: RunState) {
  const last = state.journal.at(-1);
  if (last && !last.superseded && !last.message.toolCalls.length) return last.message.content;
}
