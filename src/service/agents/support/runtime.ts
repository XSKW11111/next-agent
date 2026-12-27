import { z } from "zod";
import {
  parseSupportReceipt,
  reviewSupportAnswer,
  publishSupportReceipts,
  type SupportReceipt,
} from "../../answer/support-receipts";
import { validTerms } from "../../answer/support-receipts-validation";
import { supportSystemPrompt } from "../../agent/prompts/system";
import type { Decide, ModelTool } from "../../harness/contracts";
import type { Runtime } from "../../harness/extension";
import type { RunState } from "../../harness/state";
import type { Lease } from "../../harness/store";
import { contactQuestion, invitation, pendingClaim, pendingContact, promotionInstructions, supportIntent } from "./intent";
import { authorizedLookup, orderAccess } from "./orders";
import { outageSentence } from "../../answer/finalize-support-answer";

type Execute = (name: string, args: unknown, turnId: string, operationId: string) => Promise<unknown>;

function tool(name: string, description: string, schema: z.ZodType): ModelTool {
  return { name, description, parameters: z.toJSONSchema(schema) };
}
const order_number = z.string().optional();
const claimArgs = z.strictObject({ request: z.string().trim().min(1) });
const handoffArgs = z.strictObject({ contact_email: z.string(), reason: z.string(), order_number });
const tools = [
  tool(
    "lookup_order",
    "Look up orders by customer email.",
    z.strictObject({ email: z.string(), order_number }),
  ),
  tool(
    "search_products",
    "Search the shop catalog.",
    z.strictObject({
      mode: z.enum(["semantic", "list"]),
      query: z.string().optional(),
      filters: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
  tool(
    "claim_early_risers",
    "Check Early Risers eligibility and claim for this session on explicit request or acceptance. Only the customer request is needed.",
    claimArgs,
  ),
  tool(
    "capture_handoff",
    "Propose a handoff for review.",
    handoffArgs,
  ),
];

function sessionClaim(args: unknown) {
  // ADR 0004 keys the code by session and local day. Discard any invented identity.
  return claimArgs.strip().safeParse(args).data;
}

function replyInstructions(payload: SupportReceipt) {
  if (payload.kind === "handoff_proposed")
    return 'The proposal awaits a decision. Use the exact button labels "Confirm" and "Cancel" with capital initials. No case has been opened.';
  if (payload.kind !== "promotion_ineligible") return "";
  if (payload.reason === "timezone_unresolved")
    return "Explain that Early Risers could not verify the local time for this session. Name the promotion. No code was issued. Do not suggest retrying in this session.";
  return "No Early Risers code was issued. Explain that the current local time is outside the returned window. Copy the window exactly.";
}

function isAction(name: string) {
  return name === "claim_early_risers" || name === "capture_handoff";
}

function supportResults(state: RunState, lease: Lease) {
  const payloads: SupportReceipt[] = [];
  const missing = new Set<string>();
  const { user, promotion, handoff } = supportIntent(state, lease);
  const access = orderAccess(state, user);
  const authorizedOrderNumbers = [...(access?.numbers ?? [])].filter((id) => id !== undefined);
  if (access) missing.add("lookup_order");
  if (promotion === "request" || promotion === "accept") missing.add("claim_early_risers");
  if (handoff?.kind === "requested") missing.add("capture_handoff");
  let rejectedAction = false;
  for (const batch of state.journal) {
    if (batch.goalVersion !== state.goalVersion || batch.superseded) continue;
    for (const operation of batch.operations) {
      if (!tools.some((tool) => tool.name === operation.call.name)) continue;
      if (operation.call.name === "lookup_order") {
        if (!access || !operation.result || !operation.attempts) continue;
        const receipt = parseSupportReceipt(operation.call.name, JSON.parse(operation.result));
        if (!receipt) continue;
        const lookup = authorizedLookup(access, JSON.parse(operation.call.arguments));
        if (!lookup) continue;
        payloads.push(receipt);
        access.numbers.delete(lookup.order_number);
        if (!access.numbers.size) missing.delete(operation.call.name);
        continue;
      }
      // Neither an unsolicited action nor a rejected duplicate creates a new obligation.
      if (isAction(operation.call.name) && !missing.has(operation.call.name)) {
        rejectedAction = true;
        continue;
      }
      if (operation.result === undefined) {
        missing.add(operation.call.name);
        continue;
      }
      const result = parseSupportReceipt(operation.call.name, JSON.parse(operation.result));
      if (result) {
        payloads.push(result);
        missing.delete(operation.call.name);
      } else missing.add(operation.call.name);
    }
  }
  return { missing: [...missing], payloads, promotion, handoff, rejectedAction, access, authorizedOrderNumbers } as const;
}

function reviewReply(draft: string, results: ReturnType<typeof supportResults>) {
  const { promotion, handoff, payloads, rejectedAction } = results;
  // The customer's request determines the pending action. Validation
  // decides only whether the draft clearly presents that action.
  if (!payloads.length && handoff?.kind === "needs-contact") {
    const contact = /^(?:what|which) e-?mail(?: address)? should (?:a person|the representative|the agent) use(?: to contact you)?\?$/i;
    return contact.test(draft.trim())
      ? { text: draft, kind: "accepted", reason: "validated", pendingKind: pendingContact } as const
      : { text: contactQuestion, kind: "fallback", reason: "missing_contact", pendingKind: pendingContact } as const;
  }
  if (!payloads.length && promotion === "explain") {
    const offer = /^(?:shall I|would you like(?: me)? to) claim (?:it|early risers|the discount)(?: for you| for this discount)?\?$/i;
    const [terms, question, ...more] = draft.trim().split(/(?<=[.!?])\s+/);
    const valid = terms && question && !more.length && offer.test(question) &&
      /early risers/i.test(draft) && /\b10%/.test(terms) && /08:00[-–]10:00/.test(terms) &&
      !/[?@]|\b(?:password|e-?mail|phone|payment|purchase|claim|code|case|refund)\b/i.test(terms) &&
      validTerms(terms) && reviewSupportAnswer(terms, []).kind === "accepted";
    return valid
      ? { text: draft, kind: "accepted", reason: "validated", pendingKind: pendingClaim } as const
      : { text: invitation, kind: "fallback", reason: "missing_offer", pendingKind: pendingClaim } as const;
  }
  if (promotion === "decline" || rejectedAction) return {
    kind: "fallback",
    reason: rejectedAction ? "rejected_action" : "declined",
    text: publishSupportReceipts(payloads),
    pendingKind: undefined,
  } as const;
  return { ...reviewSupportAnswer(draft, payloads, results.authorizedOrderNumbers), pendingKind: undefined };
}

export function supportRuntime(decide: Decide, execute: Execute): Runtime {
  return {
    decide,
    tools,
    instructions: supportSystemPrompt
      .replace(
        "The server does not append its own order, product, promotion, or handoff sentences.",
        "Write a complete answer grounded in the tool results. The server checks the draft against verified receipts.",
      )
      .replace("leave the draft empty", "reply with the outage sentence"),
    async read() {
      throw Error("Unscoped support read");
    },
    extension: {
      history: {
        prior(previous) {
          // Old tool results cannot fulfill a fresh request. Preserve the
          // customer conversation, including the answer actually published.
          return previous.history.filter((entry) =>
            entry.role === "user" || (entry.role === "assistant" && !entry.toolCalls.length),
          );
        },
      },
      async prepare(_, lease, state) {
        const { promotion, missing, payloads, handoff, rejectedAction } = supportResults(state, lease);
        const answerOnly = rejectedAction && !!payloads.length && !missing.length &&
          !state.plan?.stages.some((stage) => stage.status === "pending");
        const guidance: string[] = payloads.map(replyInstructions);
        if (!missing.includes("claim_early_risers") && (promotion === "request" || promotion === "accept"))
          guidance.push("The promotion check has returned. Explain its result without calling it again.");
        else guidance.push(promotionInstructions(promotion));
        if (state.turnStart > 0 && missing.includes("claim_early_risers")) {
          guidance.push(
            "The customer made a new request. No claim check has run this turn. " +
            "Call claim_early_risers with the latest customer message before answering. " +
            "An earlier receipt cannot establish current eligibility. The tool reuses an existing code for the same session and local day.",
          );
        }
        if (payloads.some((row) => row.kind === "orders_found" || row.kind === "order_not_found")) {
          guidance.push("Keep each order number with its own status and tracking link. Copy the status labels exactly as returned.");
          if (!handoff) guidance.push("The lookup email is for orders only. No handoff was requested or proposed. Do not ask for confirmation.");
        }
        if (handoff?.kind === "needs-contact") guidance.push(contactQuestion);
        if (payloads.length && !missing.length && payloads.every((result) => result.kind === "service_unavailable"))
          guidance.push("Return only this outage message now: " + outageSentence);
        return {
          answerOnly,
          explainUnavailable(call) {
            if (!isAction(call.name) || missing.includes(call.name)) return;
            return JSON.stringify({ error: "No further action authorized. Use the verified results to answer now." });
          },
          tools: tools.filter((tool) => tool.name === "search_products" || missing.includes(tool.name)),
          instructions: guidance.filter(Boolean).join("\n"),
        };
      },
      async intercept(_, lease, state, { call, operationId }) {
        // These fixture tools use only in-process stores. Complete inside the fenced
        // dispatch transaction to keep simulated effects out of the read retry path.
        let args: unknown = JSON.parse(call.arguments);
        if (call.name === "lookup_order") {
          const { access } = supportResults(state, lease);
          if (!authorizedLookup(access, args))
            return { text: JSON.stringify({ error: "Use the requested order and customer email" }), evidenceRefs: [] };
        }
        if (isAction(call.name)) {
          const { missing, handoff } = supportResults(state, lease);
          if (!missing.includes(call.name))
            return { text: JSON.stringify({ error: "No pending customer request" }), evidenceRefs: [] };
          if (call.name === "capture_handoff") {
            const parsed = handoffArgs.safeParse(args);
            if (handoff?.kind !== "requested" || parsed.data?.contact_email.toLowerCase() !== handoff.contact)
              return { text: JSON.stringify({ error: "Use the supplied contact email" }), evidenceRefs: [] };
          } else {
            args = sessionClaim(args);
            if (!args)
              return { text: JSON.stringify({ error: "Supply the customer request" }), evidenceRefs: [] };
          }
        }
        const result = await execute(call.name, args, lease.id, operationId);
        const receipt = parseSupportReceipt(call.name, result);
        return { text: JSON.stringify(result), evidenceRefs: receipt ? [receipt.kind] : [] };
      },
      async consume() {
        throw Error("Unexpected support inbox payload");
      },
      async finish(_, lease, state, effect) {
        if (effect.kind !== "finish") {
          state.pendingAction = undefined;
          return effect;
        }
        const results = supportResults(state, lease);
        const { missing } = results;
        if (missing.length) {
          // Repeating the same unsupported answer to the same input after
          // correction provides no new evidence. Never replay an old receipt.
          const previous = state.journal.at(-2);
          if (previous && previous.inputSeq === lease.input_seq && !previous.superseded &&
              !previous.operations.length && previous.message.content === effect.text) {
            state.pendingAction = undefined;
            return { kind: "fail", text: "I couldn't verify the requested information. Please try again." };
          }
          state.history.push({
            role: "system",
            content: "A previous turn cannot verify this request. Resolve missing tool results before answering: " +
              missing.join(", ") + ". Call the available tool now for the current request.",
          });
          return { kind: "yield" };
        }
        const review = reviewReply(effect.text, results);
        state.publication = { kind: review.kind, reason: review.reason };
        state.pendingAction = review.pendingKind ? {
          kind: review.pendingKind,
          id: crypto.randomUUID(),
          sessionId: lease.session_id,
          originTurnId: lease.id,
          goalVersion: state.goalVersion,
        } : undefined;
        return { kind: "finish", text: review.text };
      },
    },
  };
}
