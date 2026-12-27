import { z } from "zod";
import {
  parseSupportReceipt,
  publishSupportAnswer,
  publishSupportReceipts,
  type SupportReceipt,
} from "../answer/support-receipts";
import { supportSystemPrompt } from "../agent/prompts/system";
import type { Decide, ModelTool } from "../harness/contracts";
import type { Runtime } from "../harness/extension";
import type { RunState } from "../harness/state";
import { contactQuestion, invitation, promotionInstructions, supportIntent } from "./support-intent";
import { outageSentence } from "../answer/finalize-support-answer";
import type { supportFixture } from "./support-fixture";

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

function supportResults(state: RunState) {
  const payloads: SupportReceipt[] = [];
  const missing = new Set<string>();
  const { user, promotion, handoff } = supportIntent(state);
  if (/\borders?\b/i.test(user) && /@/.test(user)) missing.add("lookup_order");
  if (promotion === "request" || promotion === "accept") missing.add("claim_early_risers");
  if (handoff?.kind === "requested") missing.add("capture_handoff");
  let rejectedAction = false;
  for (const batch of state.journal) {
    if (batch.goalVersion !== state.goalVersion || batch.superseded) continue;
    for (const operation of batch.operations) {
      if (!tools.some((tool) => tool.name === operation.call.name)) continue;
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
  return { missing: [...missing], payloads, promotion, handoff, rejectedAction } as const;
}

export function supportRuntime(decide: Decide, execute: ReturnType<typeof supportFixture>): Runtime {
  return {
    decide,
    tools,
    instructions: supportSystemPrompt
      .replace(
        "The server does not append its own order, product, promotion, or handoff sentences.",
        "The server publishes verified action receipts for promotion claims and handoffs, including accompanying reads.",
      )
      .replace("leave the draft empty", "reply with the outage sentence"),
    async read() {
      throw Error("Unscoped support read");
    },
    extension: {
      async prepare(_, _lease, state) {
        const { promotion, missing, payloads, handoff } = supportResults(state);
        const guidance: string[] = payloads.map(replyInstructions);
        if (!missing.includes("claim_early_risers") && (promotion === "request" || promotion === "accept"))
          guidance.push("The promotion check has returned. Explain its result without calling it again.");
        else guidance.push(promotionInstructions(promotion));
        if (handoff?.kind === "needs-contact") guidance.push(contactQuestion);
        if (payloads.length && !missing.length && payloads.every((result) => result.kind === "service_unavailable"))
          guidance.push("Return only this outage message now: " + outageSentence);
        return {
          tools: tools.filter((tool) => !isAction(tool.name) || missing.includes(tool.name)),
          instructions: guidance.filter(Boolean).join("\n"),
        };
      },
      async intercept(_, lease, state, { call, operationId }) {
        // These fixture tools use only in-process stores. Complete inside the fenced
        // dispatch transaction to keep simulated effects out of the read retry path.
        let args: unknown = JSON.parse(call.arguments);
        if (isAction(call.name)) {
          const { missing, handoff } = supportResults(state);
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
      async finish(_, _lease, state, effect) {
        if (effect.kind !== "finish") return effect;
        const { promotion, handoff, missing, payloads, rejectedAction } = supportResults(state);
        if (missing.length) {
          state.history.push({
            role: "system",
            content: "Resolve missing tool results before answering: " + missing.join(", "),
          });
          return { kind: "yield" };
        }
        if (!payloads.length && handoff?.kind === "needs-contact") return { kind: "finish", text: contactQuestion };
        if (!payloads.length && promotion === "explain") return { kind: "finish", text: invitation };
        const text = promotion === "decline" || rejectedAction
          ? publishSupportReceipts(payloads)
          : publishSupportAnswer(effect.text, payloads);
        // Only the two server responses above may create pending consent. Check the final
        // text after filtering, since removing unsafe sentences can reveal a copied prompt.
        if (text === invitation || text === contactQuestion)
          return { kind: "finish", text: "No action was taken." };
        return { kind: "finish", text };
      },
    },
  };
}
