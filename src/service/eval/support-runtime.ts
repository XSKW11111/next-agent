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
import { invitation, promotionInstructions, promotionIntent } from "./support-promotion";
import type { supportFixture } from "./support-fixture";

function tool(name: string, description: string, schema: z.ZodType): ModelTool {
  return { name, description, parameters: z.toJSONSchema(schema) };
}
const order_number = z.string().optional();
const claimArgs = z.strictObject({ request: z.string().trim().min(1) });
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
    z.strictObject({ contact_email: z.string(), reason: z.string(), order_number }),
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

function supportResults(state: RunState) {
  const payloads: SupportReceipt[] = [];
  const missing = new Set<string>();
  const user =
    state.history
      .slice(state.turnStart)
      .filter((message) => message.role === "user")
      .at(-1)?.content ?? "";
  if (/\borders?\b/i.test(user) && /@/.test(user)) missing.add("lookup_order");
  const intent = promotionIntent(state);
  const requested = intent === "request" || intent === "accept";
  let rejectedClaim = false;
  if (requested) missing.add("claim_early_risers");
  if (/\bperson\b/i.test(user) && /@/.test(user)) missing.add("capture_handoff");
  for (const batch of state.journal) {
    if (batch.goalVersion !== state.goalVersion || batch.superseded) continue;
    for (const operation of batch.operations) {
      if (!tools.some((tool) => tool.name === operation.call.name)) continue;
      // A pending or rejected duplicate cannot reopen a fulfilled claim.
      if (operation.call.name === "claim_early_risers" && !missing.has(operation.call.name)) {
        rejectedClaim = !requested;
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
  return { missing: [...missing], payloads, intent, rejectedClaim } as const;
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
      .replace("leave the draft empty", "reply with the outage sentence") +
      " Early Risers uses this session. Never ask for an email to claim it. A short affirmative reply accepts only an immediate, unambiguous invitation to claim.",
    async read() {
      throw Error("Unscoped support read");
    },
    extension: {
      async prepare(_, _lease, state) {
        const { intent, missing, payloads } = supportResults(state);
        const pending = missing.includes("claim_early_risers");
        const guidance = !pending && (intent === "request" || intent === "accept")
          ? "The promotion check has returned. Explain its result without calling it again."
          : promotionInstructions(intent);
        return {
          tools: tools.filter((tool) => tool.name !== "claim_early_risers" || pending),
          instructions: [guidance, ...payloads.map(replyInstructions)].filter(Boolean).join("\n"),
        };
      },
      async intercept(_, lease, state, { call, operationId }) {
        // These fixture tools use only in-process stores. Complete inside the fenced
        // dispatch transaction to keep simulated effects out of the read retry path.
        let args: unknown = JSON.parse(call.arguments);
        if (call.name === "claim_early_risers") {
          if (!supportResults(state).missing.includes(call.name))
            return { text: JSON.stringify({ error: "No pending promotion request" }), evidenceRefs: [] };
          args = sessionClaim(args);
          if (!args)
            return { text: JSON.stringify({ error: "Supply the customer request" }), evidenceRefs: [] };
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
        const { intent, missing, payloads, rejectedClaim } = supportResults(state);
        if (missing.length) {
          state.history.push({
            role: "system",
            content: "Resolve missing tool results before answering: " + missing.join(", "),
          });
          return { kind: "yield" };
        }
        if (!payloads.length && intent === "explain") return { kind: "finish", text: invitation };
        if (intent === "decline" || rejectedClaim)
          return {
            kind: "finish",
            text: payloads.length ? publishSupportReceipts(payloads) : "No promotion was claimed.",
          };
        return { kind: "finish", text: publishSupportAnswer(effect.text, payloads) };
      },
    },
  };
}
