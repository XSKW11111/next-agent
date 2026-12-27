import type { EarlyRisersCodeRecord } from "../business/promotion/claim-early-risers";
import { z } from "zod";
import { orderNumberSchema } from "../../domain/order";
import { sessionSchema, type UnmatchedOrderStreak } from "../../domain/session";
import type { Proposal } from "../../domain/handoff";
import { debugOrderCatalog } from "../../infra/debug-catalog";
import { outageSentence } from "../answer/finalize-support-answer";
import type { Decide } from "../harness/contracts";
import { runSupportTool } from "../tool/support-tools";
import type { LiveAskContext } from "./live-cases";

const toolName = z.enum(["lookup_order", "search_products", "claim_early_risers", "capture_handoff"]);
const product = { name: "Summit Pro X Skis", stockLevel: 3 };

// One closure per isolated synthetic customer. No production stores are injected.
export function supportFixture(context: LiveAskContext, sessionId: string) {
  const session = sessionSchema.parse({
    id: sessionId,
    unmatchedOrderStreak: 0,
    localTimezone:
      context.variant === "unresolved" ? { kind: "unresolved" } : { kind: "resolved", name: "UTC" },
  });
  const outside = context.id === "early-risers-outside" || context.variant === "outside";
  const now = new Date(outside ? "2026-10-01T11:00:00Z" : "2026-10-01T09:00:00Z");
  const issued = new Map<string, EarlyRisersCodeRecord>();
  const proposals = new Map<string, Proposal>();
  let streak: UnmatchedOrderStreak = 0;
  const catalog = debugOrderCatalog(context.id === "order-outage" ? "order-outage" : "email-orders");
  return async (name: string, args: unknown, turnId: string, proposalId: string) => {
    return runSupportTool({
      name: toolName.parse(name),
      args,
      sessionId: session.id,
      signal: undefined,
      dependencies: {
        orders: {
          catalog:
            context.id === "order-found"
              ? {
                  async listOrdersForEmail(email) {
                    return {
                      kind: "ready",
                      orders:
                        email === "jane.smith@example.com"
                          ? [
                              {
                                orderNumber: orderNumberSchema.parse("#W002"),
                                status: "shipped",
                                trackingNumber: "TRK002",
                              },
                            ]
                          : [],
                    };
                  },
                }
              : catalog,
          streaks: {
            async read() {
              return { kind: "ready", streak };
            },
            async write(_, value) {
              streak = value;
              return { kind: "ready" };
            },
          },
        },
        products: {
          embedder: {
            async embed() {
              return [1];
            },
          },
          catalog: {
            async matchProducts() {
              return [{ product, similarity: 1 }];
            },
            async listProducts() {
              return [product];
            },
          },
        },
        promotion: {
          session,
          now,
          store: {
            async insertOrReuse(key, create) {
              const identity = JSON.stringify([key.sessionId, key.validOn, key.timezone, key.email]);
              const saved = issued.get(identity);
              if (saved) return saved;
              const record = create();
              issued.set(identity, record);
              return record;
            },
          },
        },
        handoff: {
          turnId,
          proposalId,
          store: {
            listProposals: () => [...proposals.values()],
            findProposalForTurn: (_, id) => [...proposals.values()].find((row) => row.turnId === id),
            findProposal: (id) => proposals.get(id),
            saveProposal: (row) => proposals.set(row.id, row),
            findCase: () => undefined,
            saveCase: () => {
              throw Error("Unexpected confirmation");
            },
          },
        },
      },
    });
  };
}

// Replay exercises plumbing, not model quality. The reply follows the tool result.
export const recordedSupport: Decide = async ({ messages }) => {
  const latest = messages.at(-1);
  const reply = (content: string) => ({ message: { role: "assistant" as const, content, toolCalls: [] } });
  if (latest?.role === "tool") {
    const payload = z
      .object({ kind: z.string(), code: z.string().optional() })
      .parse(JSON.parse(latest.content));
    if (payload.kind === "service_unavailable") return reply(outageSentence);
    if (payload.kind === "order_not_found") return reply("No order matches that number.");
    if (payload.kind === "handoff_proposed") return reply("Please Confirm or Cancel.");
    if (payload.kind === "products_found") return reply("Summit Pro X Skis are in stock.");
    if (payload.kind.startsWith("promotion"))
      return reply(payload.code ?? "Early Risers is available 08:00-10:00.");
    return reply(
      latest.content.includes("#W003")
        ? "#W002 in-transit and #W003 processing."
        : "#W002 shipped https://track.example/TRK002",
    );
  }
  const prompt = messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
  const call = (name: string, args: unknown) => ({
    message: {
      role: "assistant" as const,
      content: "",
      toolCalls: [{ name, id: crypto.randomUUID(), arguments: JSON.stringify(args) }],
    },
  });
  if (prompt.includes("discounts")) return reply("Early Risers offers 10% from 08:00-10:00. Want to claim?");
  if (prompt.includes("skis")) return call("search_products", { mode: "semantic", query: "skis" });
  if (prompt.includes("person"))
    return call("capture_handoff", { contact_email: "person@example.com", reason: "shipment" });
  if (/yes|claim/i.test(prompt)) return call("claim_early_risers", { request: prompt });
  const order_number = prompt.match(/#W\d+/)?.[0];
  return call("lookup_order", { email: "jane.smith@example.com", order_number });
};
