import { parse } from "../../src/domain/parse";
import { orderNumberSchema } from "../../src/domain/order";
import { sessionIdSchema, type SessionId } from "../../src/domain/session";
import type { Pool } from "pg";
import { z } from "zod";
import {
  lookupOrder,
  type OrderCatalog,
  type OrderStreakStore,
} from "../../src/service/business/order/lookup-order";
import { runStep } from "../../src/service/harness/driver";
import type { Runtime } from "../../src/service/harness/extension";
import { admit, createSession, events } from "../../src/service/harness/store";
import { redisCommand } from "./redis-client";

const sqliteUrl = process.env.SQLITE_URL ?? "http://sqlite:3001";
const redisHost = process.env.REDIS_HOST ?? "redis";
const redisPort = Number(process.env.CACHE_REDIS_PORT ?? "6379");
const cacheKey = "local-load:orders:ada@example.com";
const customerText = "Where is order W002?";
export const expectedReply = "Your order #W002 is shipped.";
const orderFixture = "W002:shipped:1Z";

export type CacheOutcome = "hit" | "miss" | "unavailable";
export type TurnReply = {
  readonly sessionId: SessionId;
  readonly turnId: SessionId;
  readonly reply: string;
  readonly cacheOutcome: CacheOutcome;
};

async function sqlite(path: string, method: string, value?: unknown): Promise<unknown> {
  const response = await fetch(`${sqliteUrl}${path}`, {
    method,
    ...(value === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(value) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`SQLite ${method} ${path} returned ${response.status}`);
  return response.json();
}

function orders(
  id: SessionId,
  recordCache: (outcome: CacheOutcome) => void,
): {
  catalog: OrderCatalog;
  streaks: OrderStreakStore;
} {
  return {
    catalog: {
      async listOrdersForEmail(email) {
        if (email !== "ada@example.com") return { kind: "ready", orders: [] };
        let cached: string | null;
        let cacheAvailable = true;
        try {
          cached = await redisCommand(redisHost, redisPort, "GET", cacheKey);
        } catch {
          recordCache("unavailable");
          cached = null;
          cacheAvailable = false;
        }
        if (cached === null && cacheAvailable) {
          try {
            await redisCommand(redisHost, redisPort, "SET", cacheKey, orderFixture, "EX", "600");
            recordCache("miss");
          } catch {
            recordCache("unavailable");
          }
        } else if (cached === orderFixture) {
          recordCache("hit");
        } else if (cached !== null) {
          throw new Error("order fixture cache is corrupt");
        }
        const orderNumber = parse(orderNumberSchema, "W002");
        if (!orderNumber.ok) throw new Error("fixture order number is invalid");
        return {
          kind: "ready",
          orders: [{ orderNumber: orderNumber.value, status: "shipped", trackingNumber: "1Z" }],
        };
      },
    },
    streaks: {
      async read() {
        const raw = await sqlite("/sessions", "POST", { id });
        if (typeof raw !== "object" || raw === null || !("streak" in raw) || raw.streak !== 0) {
          return { kind: "unavailable" };
        }
        return { kind: "ready", streak: 0 };
      },
      async write(_sessionId, streak) {
        await sqlite("/streak", "PUT", { id, streak });
        return { kind: "ready" };
      },
    },
  };
}

const args = { email: "ada@example.com", order_number: "W002" };
const owner = "a".repeat(64);

export function createLoadRunner(pool: Pool) {
  // A step may claim any pending session in this replica's isolated schema.
  const outcomes = new Map<string, CacheOutcome>();
  const runtime: Runtime = {
    instructions: "Look up the order and report its status.",
    tools: [{ name: "lookup_order", description: "Read shipping status", parameters: { type: "object" } }],
    async decide({ messages }) {
      const result = messages.find((message) => message.role === "tool");
      if (result) {
        z.object({ kind: z.literal("orders_found") }).parse(JSON.parse(result.content));
        return { message: { role: "assistant", content: expectedReply, toolCalls: [] } };
      }
      return {
        message: {
          role: "assistant",
          content: "Looking up the order.",
          toolCalls: [{ id: "lookup-1", name: "lookup_order", arguments: JSON.stringify(args) }],
        },
      };
    },
    async read({ lease, call, operationId }) {
      const id = sessionIdSchema.parse(lease.session_id);
      const { catalog, streaks } = orders(id, (outcome) => outcomes.set(id, outcome));
      const input = z
        .strictObject({ email: z.email(), order_number: z.string() })
        .parse(JSON.parse(call.arguments));
      const result = await lookupOrder(catalog, streaks, {
        sessionId: id,
        email: input.email,
        orderNumber: input.order_number,
      });
      return { text: JSON.stringify(result), evidenceRefs: [operationId] };
    },
  };

  return async function runSimulatedTurn(id: SessionId): Promise<TurnReply> {
    await createSession(pool, id, owner);
    try {
      const receipt = await admit(pool, owner, {
        sessionId: id,
        requestId: id,
        lane: "next-turn",
        text: customerText,
      });
      if ("error" in receipt) throw Error(receipt.error);
      const deadline = AbortSignal.timeout(30_000);
      while (true) {
        deadline.throwIfAborted();
        const worked = await runStep(pool, runtime);
        const terminal = (await events(pool, owner, id, 0))?.find(
          (event) => event.kind === "completed" || event.kind === "failed",
        );
        if (terminal) {
          const cacheOutcome = outcomes.get(id);
          if (terminal.kind !== "completed" || terminal.text !== expectedReply || !cacheOutcome) {
            throw Error("Agent did not complete the order lookup");
          }
          await sqlite("/messages", "POST", {
            sessionId: id,
            turnId: id,
            customerText,
            reply: terminal.text,
          });
          return { sessionId: id, turnId: id, reply: terminal.text, cacheOutcome };
        }
        if (!worked) await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      outcomes.delete(id);
    }
  };
}
