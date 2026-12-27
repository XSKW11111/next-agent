import { z } from "zod";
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
    z.strictObject({ request: z.string(), email: z.string().optional() }),
  ),
  tool(
    "capture_handoff",
    "Propose a handoff for review.",
    z.strictObject({ contact_email: z.string(), reason: z.string(), order_number }),
  ),
];

function auditSupport(state: RunState, draft: string) {
  const payloads: unknown[] = [];
  const missing = new Set<string>();
  // Limit obligations to explicit requests in the current goal. An earlier
  // lookup cannot establish the disposition of a new order.
  const user =
    state.history
      .slice(state.turnStart)
      .filter((message) => message.role === "user")
      .at(-1)?.content ?? "";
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
  return { missing: [...missing], text: finalizeSupportAnswer({ draft, toolPayloads: payloads }) };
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
      async prepare() {
        return { tools, instructions: "" };
      },
      async intercept(_, lease, _state, { call, operationId }) {
        // These fixture tools use only in-process stores. Complete inside the fenced
        // dispatch transaction to keep simulated effects out of the read retry path.
        const result = await execute(call.name, JSON.parse(call.arguments), lease.id, operationId);
        return { text: JSON.stringify(result), evidenceRefs: [operationId] };
      },
      async consume() {
        throw Error("Unexpected support inbox payload");
      },
      async finish(_, _lease, state, effect) {
        if (effect.kind !== "finish") return effect;
        const audit = auditSupport(state, effect.text);
        if (audit.missing.length) {
          state.history.push({
            role: "system",
            content: "Resolve missing tool results before answering: " + audit.missing.join(", "),
          });
          return { kind: "yield" };
        }
        return { kind: "finish", text: audit.text };
      },
    },
  };
}
