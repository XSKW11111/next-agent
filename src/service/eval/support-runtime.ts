import { z } from "zod";
import { parseHandoffResult } from "../../domain/handoff";
import { parsePromotionResult } from "../../domain/promotion";
import { finalizeSupportAnswer } from "../answer/finalize-support-answer";
import { supportSystemPrompt } from "../agent/prompts/system";
import type { Decide, ModelTool } from "../harness/contracts";
import type { Runtime } from "../harness/extension";
import type { RunState } from "../harness/state";
import type { supportFixture } from "./support-fixture";

function tool(name: string, description: string, schema: z.ZodType): ModelTool {
  return { name, description, parameters: z.toJSONSchema(schema) };
}
const order_number = z.string().optional();
const claimArgs = z.strictObject({ request: z.string(), email: z.string().optional() });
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
    "Claim the local promotion on explicit request.",
    claimArgs,
  ),
  tool(
    "capture_handoff",
    "Propose a handoff for review.",
    z.strictObject({ contact_email: z.string(), reason: z.string(), order_number }),
  ),
];

function customerRequest(state: RunState) {
  return (
    state.history
      .slice(state.turnStart)
      .filter((message) => message.role === "user")
      .at(-1)?.content ?? ""
  );
}

function claimForCustomer(args: unknown, state: RunState) {
  const claim = claimArgs.safeParse(args);
  if (!claim.success || claim.data.email === undefined) return args;
  const email = claim.data.email.trim().toLowerCase();
  const words = customerRequest(state).toLowerCase().split(/[\s,;:<>()"!?]+/);
  if (z.email().safeParse(email).success && words.some((word) => word.replace(/\.$/, "") === email))
    return { request: claim.data.request, email };
  return { request: claim.data.request };
}

function replyInstructions(payload: unknown) {
  if (parseHandoffResult(payload).ok)
    return 'The proposal awaits a decision. Use the exact button labels "Confirm" and "Cancel" with capital initials. No case has been opened.';
  const claim = parsePromotionResult(payload);
  if (!claim.ok || claim.value.kind !== "promotion_ineligible") return "";
  if (claim.value.reason === "timezone_unresolved")
    return "Explain that Early Risers could not verify the local time for this session. Name the promotion. No code was issued. Do not suggest retrying in this session.";
  return "No Early Risers code was issued. Explain that the current local time is outside the returned window. Copy the window exactly.";
}

function supportResults(state: RunState) {
  const payloads: unknown[] = [];
  const missing = new Set<string>();
  const user = customerRequest(state);
  if (/\borders?\b/i.test(user) && /@/.test(user)) missing.add("lookup_order");
  if (/\bclaim\b/i.test(user) && /early risers/i.test(user)) missing.add("claim_early_risers");
  if (/\bperson\b/i.test(user) && /@/.test(user)) missing.add("capture_handoff");
  for (const batch of state.journal) {
    if (batch.goalVersion !== state.goalVersion || batch.superseded) continue;
    for (const operation of batch.operations) {
      if (!tools.some((tool) => tool.name === operation.call.name)) continue;
      if (operation.result === undefined) {
        missing.add(operation.call.name);
        continue;
      }
      const result: unknown = JSON.parse(operation.result);
      if (z.object({ kind: z.string() }).safeParse(result).success) {
        payloads.push(result);
        missing.delete(operation.call.name);
      } else missing.add(operation.call.name);
    }
  }
  return { missing: [...missing], payloads };
}

export function supportRuntime(decide: Decide, execute: ReturnType<typeof supportFixture>): Runtime {
  return {
    decide,
    tools,
    instructions: supportSystemPrompt.replace("leave the draft empty", "reply with the outage sentence"),
    async read() {
      throw Error("Unscoped support read");
    },
    extension: {
      async prepare(_, _lease, state) {
        const { payloads } = supportResults(state);
        return { tools, instructions: payloads.map(replyInstructions).filter(Boolean).join("\n") };
      },
      async intercept(_, lease, state, { call, operationId }) {
        // These fixture tools use only in-process stores. Complete inside the fenced
        // dispatch transaction to keep simulated effects out of the read retry path.
        const args: unknown = JSON.parse(call.arguments);
        const result = await execute(
          call.name,
          call.name === "claim_early_risers" ? claimForCustomer(args, state) : args,
          lease.id,
          operationId,
        );
        return { text: JSON.stringify(result), evidenceRefs: [operationId] };
      },
      async consume() {
        throw Error("Unexpected support inbox payload");
      },
      async finish(_, _lease, state, effect) {
        if (effect.kind !== "finish") return effect;
        const { missing, payloads } = supportResults(state);
        if (missing.length) {
          state.history.push({
            role: "system",
            content: "Resolve missing tool results before answering: " + missing.join(", "),
          });
          return { kind: "yield" };
        }
        return { kind: "finish", text: finalizeSupportAnswer({ draft: effect.text, toolPayloads: payloads }) };
      },
    },
  };
}
