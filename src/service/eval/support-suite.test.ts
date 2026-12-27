import { Pool } from "pg";
import { expect, it } from "vitest";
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
