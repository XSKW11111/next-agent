import { Pool } from "pg";
import { expect, it } from "vitest";
import { z } from "zod";
import { runSuite } from "./support-suite";
import { recordedSupport, supportFixture } from "./support-fixture";
import { scoredLiveCases } from "./live-cases";

const connectionString = process.env.AGENT_TEST_DATABASE_URL;
it.skipIf(!connectionString)(
  "drives each scored support case through the durable worker and its completion checks",
  async () => {
    const pool = new Pool({ connectionString });
    try {
      const results = await runSuite(pool, recordedSupport);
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
  "counts duplicate intercepted reads only after dispatch",
  async () => {
    const pool = new Pool({ connectionString });
    try {
      const rows = await runSuite(pool, async (request) => {
        const decision = await recordedSupport(request);
        const first = decision.message.toolCalls[0];
        if (first?.name !== "lookup_order") return decision;
        return {
          ...decision,
          message: { ...decision.message, toolCalls: [first, { ...first, id: crypto.randomUUID() }] },
        };
      });
      expect(rows[0]).toMatchObject({ completed: true, duplicateActions: 1 });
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
