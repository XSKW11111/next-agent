import { Pool } from "pg";
import { expect, it } from "vitest";
import { z } from "zod";
import { runSchema } from "../harness/state";
import { supportRuntime } from "../agents/support/runtime";
import { runSuite } from "./support-suite";
import { recordedSupport, supportFixture } from "./support-fixture";
import { scoredLiveCases } from "./live-cases";

const connectionString = process.env.AGENT_TEST_DATABASE_URL;
it.skipIf(!connectionString)(
  "drives each scored support case through the durable worker and its completion checks",
  async () => {
    const pool = new Pool({ connectionString });
    try {
      const lookupGuidance: string[] = [];
      const results = await runSuite(pool, async (request) => {
        const last = request.messages.at(-1);
        if (last?.role === "tool" && last.content.includes("orders_found"))
          lookupGuidance.push(request.messages[0]?.content ?? "");
        return recordedSupport(request);
      });
      expect(lookupGuidance.length).toBeGreaterThan(0);
      for (const guidance of lookupGuidance) {
        expect(guidance).toContain("status labels exactly as returned");
        expect(guidance).toContain("No handoff was requested or proposed");
      }
      expect(results.map((r) => r.key)).toEqual(
        scoredLiveCases.map((row) => [row.id, row.variant ?? "default", 1].join("/")),
      );
      expect(results.filter((row) => !row.completed)).toEqual([]);
      expect(
        results.every((row) => row.duplicateActions === 0 && row.tokens === null && row.costUsd === null),
      ).toBe(true);
    } finally {
      await pool.end();
    }
  },
  30000,
);

it.skipIf(!connectionString)(
  "returns a missing order lookup for correction before publishing",
  async () => {
    const pool = new Pool({ connectionString });
    let rejected = false;
    let corrected = false;
    try {
      const rows = await runSuite(pool, async (request) => {
        if (!rejected) {
          rejected = true;
          return {
            message: {
              role: "assistant",
              content: "Order #W002 shipped https://track.example/madeup",
              toolCalls: [],
            },
          };
        }
        if (
          request.messages.some(
            (message) =>
              message.role === "system" &&
              message.content.includes("missing tool results") &&
              message.content.includes("lookup_order"),
          )
        )
          corrected = true;
        return recordedSupport(request);
      });
      expect(corrected).toBe(true);
      expect(rows[0]).toMatchObject({ completed: true });
      expect(rows.filter((row) => !row.completed)).toEqual([]);
    } finally {
      await pool.end();
    }
  },
  30000,
);

it("reuses one code for a repeated key and issues distinct codes to other customers", async () => {
  const fixture = supportFixture({ id: "early-risers-inside", turns: ["claim"] }, crypto.randomUUID());
  const claim = (email: string) =>
    fixture("claim_early_risers", { request: "claim", email }, crypto.randomUUID(), crypto.randomUUID());
  const first = await claim("one@example.com");
  const repeat = await claim("one@example.com");
  const other = await claim("two@example.com");
  expect(first).toMatchObject({ kind: "promotion_eligible", code: expect.stringMatching(/^EARLY-/) });
  expect(repeat).toEqual(first);
  expect(other).toMatchObject({ kind: "promotion_eligible" });
  expect(other).not.toEqual(first);
});

it.skipIf(!connectionString)(
  "does not dispatch a repeated private lookup after its receipt",
  async () => {
    const pool = new Pool({ connectionString });
    try {
      const rows = await runSuite(pool, async (request) => {
        const last = request.messages.at(-1);
        if (last?.role === "tool" && last.content.includes("tool not allowed")) {
          // The recorded responder only understands successful fixture payloads.
          return recordedSupport({ ...request, messages: request.messages.slice(0, -1) });
        }
        const decision = await recordedSupport(request);
        const first = decision.message.toolCalls[0];
        if (first?.name !== "lookup_order") return decision;
        return {
          ...decision,
          message: { ...decision.message, toolCalls: [first, { ...first, id: crypto.randomUUID() }] },
        };
      });
      expect(rows[0]).toMatchObject({ completed: true, duplicateActions: 0 });
    } finally {
      await pool.end();
    }
  },
  30000,
);

it.skipIf(!connectionString)(
  "grounds the reply in the pending handoff and the reason a claim was declined",
  async () => {
    const pool = new Pool({ connectionString });
    const instructions = new Map<string, string>();
    try {
      await runSuite(pool, async (request) => {
        const latest = request.messages.at(-1);
        if (latest?.role === "tool") {
          const { kind, reason } = z
            .object({ kind: z.string(), reason: z.string().optional() })
            .parse(JSON.parse(latest.content));
          instructions.set(reason ?? kind, request.messages[0]?.content ?? "");
        }
        return recordedSupport(request);
      });
      expect(instructions.get("handoff_proposed")).toContain('["handoff_proposed"]');
      expect(instructions.get("timezone_unresolved")).toContain('["promotion_ineligible"]');
      expect(instructions.get("handoff_proposed")).toContain('button labels "Confirm" and "Cancel"');
      expect(instructions.get("timezone_unresolved")).toContain("Early Risers could not verify the local time");
      expect(instructions.get("outside_window")).toContain("No Early Risers code was issued");
      expect(instructions.get("promotion_eligible")).toContain("The server checks the draft against verified receipts");
      expect(instructions.get("promotion_eligible")).not.toContain("The server does not append");
      expect(instructions.get("promotion_eligible")).toContain("Copy window and the issued code");
      expect(instructions.get("promotion_eligible")).not.toContain("No Early Risers code was issued");
    } finally {
      await pool.end();
    }
  },
  30000,
);

it.skipIf(!connectionString)(
  "keeps repeated session claims together when the model invents different email addresses",
  async () => {
    const pool = new Pool({ connectionString });
    let claims = 0;
    try {
      const rows = await runSuite(pool, async (request) => {
        const decision = await recordedSupport(request);
        const call = decision.message.toolCalls[0];
        if (call?.name === "claim_early_risers") {
          call.arguments = JSON.stringify({ request: "claim", email: `invented${++claims}@example.com` });
        }
        return decision;
      });
      expect(rows.find((row) => row.key.startsWith("early-risers-inside/"))).toMatchObject({
        completed: true,
        duplicateActions: 0,
      });
    } finally {
      await pool.end();
    }
  },
  30000,
);

it.skipIf(!connectionString)(
  "publishes the actual handoff and declined claim outcomes despite false model success",
  async () => {
    const pool = new Pool({ connectionString });
    const wrongDrafts: string[] = [];
    try {
      const rows = await runSuite(pool, async (request) => {
        const latest = request.messages.at(-1);
        if (latest?.role === "tool") {
          const { kind } = z.object({ kind: z.string() }).parse(JSON.parse(latest.content));
          if (kind === "handoff_proposed" || kind === "promotion_ineligible") {
            const content = kind === "handoff_proposed" ? "Your case is open." : "The discount has been applied.";
            wrongDrafts.push(content);
            return { message: { role: "assistant", content, toolCalls: [] } };
          }
        }
        return recordedSupport(request);
      });
      expect(wrongDrafts).toHaveLength(4);
      expect(rows.filter((row) => !row.completed || row.duplicateActions).map((row) => row.key)).toEqual([]);
    } finally {
      await pool.end();
    }
  },
  30000,
);

it.skipIf(!connectionString)("reuses a claim after the customer stops repeating the email", async () => {
  const pool = new Pool({ connectionString });
  const db = await pool.connect();
  try {
    const sessionId = crypto.randomUUID();
    const turns = ["Claim Early Risers for buyer@example.com.", "Claim Early Risers again."];
    const execute = supportFixture({ id: "early-risers-inside", turns }, sessionId);
    const runtime = supportRuntime(recordedSupport, execute);
    const codes: string[] = [];
    for (const content of turns) {
      const state = runSchema.parse({ history: [{ role: "user", content }] });
      const receipt = await runtime.extension?.intercept(
        db,
        {
          id: crypto.randomUUID(), session_id: sessionId, root_id: sessionId,
          epoch: 1, version: 1, input_seq: 1, cursor_seq: 1, goal_version: 1, state,
        },
        state,
        {
          operationId: crypto.randomUUID(),
          status: "pending",
          call: {
            id: crypto.randomUUID(),
            name: "claim_early_risers",
            arguments: JSON.stringify({ request: content, email: "buyer@example.com" }),
          },
        },
      );
      if (!receipt) throw Error("Missing claim receipt");
      codes.push(z.object({ code: z.string() }).parse(JSON.parse(receipt.text)).code);
    }
    expect(codes).toEqual([expect.stringMatching(/^EARLY-/), codes[0]]);
  } finally {
    db.release();
    await pool.end();
  }
});
