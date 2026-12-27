import { Pool } from "pg";
import { expect, it } from "vitest";
import { runSuite } from "./support-suite";
import { recordedSupport } from "./support-fixture";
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
