import { Pool } from "pg";
import { expect, it } from "vitest";
import { runSchema } from "../harness/state";
import { observeSupportTurn } from "./support-metrics";
import { compareTrials, summarize } from "./inspect-turn";
import { recordedSupport } from "./support-fixture";
import { runSuite } from "./support-suite";

const connectionString = process.env.AGENT_TEST_DATABASE_URL;

it.skipIf(!connectionString)("separates a wrong draft from a recovered publication on the same run", async () => {
  const pool = new Pool({ connectionString });
  try {
    const rows = await runSuite(pool, async (request) => {
      const latest = request.messages.at(-1);
      if (latest?.role === "user" && latest.content === "What discounts do you offer?")
        return { message: { role: "assistant", content: "Hello.", toolCalls: [] } };
      if (latest?.role === "tool" && latest.content.includes("handoff_proposed"))
        return { message: { role: "assistant", content: "Your case is open. private@example.com", toolCalls: [] } };
      return recordedSupport(request);
    });
    const short = rows.filter((row) => row.key.startsWith("early-risers-short-accept/"));
    expect(short).toHaveLength(3);
    for (const row of short) {
      expect(row.completed).toBe(true);
      expect(row.metrics?.draftPassed).toBe(false);
    }
    const handoff = rows.find((row) => row.key.startsWith("handoff-propose/"));
    expect(handoff).toMatchObject({
      completed: true,
      metrics: {
        draftPassed: false,
        turns: [{
          model: { requested: true, decisions: 2 },
          context: { requests: 2, activeInput: 2, offered: true, feedback: 1, exchanges: 1 },
          execution: { paired: 1, calls: 1, invocations: 1, expectedReceipt: true },
          control: { terminal: "completed", rejectedDrafts: 0 },
          publication: { changed: true, kind: "fallback" },
        }],
      },
    });
    expect(summarize(rows).metrics).toMatchObject({
      measuredTrials: 12,
      turns: 16,
      model: { requested: { passed: 12, known: 12 } },
      context: { priorExchange: { passed: 4, known: 4 } },
      execution: { expectedReceipt: { passed: 12, known: 12 } },
      control: { completed: { passed: 16, known: 16 } },
      publication: { publishedGrade: { passed: 12, known: 12 } },
    });
    expect(JSON.stringify(rows)).not.toMatch(/example\.com|Your case|TRK002|EARLY-|#W002/);
    const legacy = rows.map(({ key, completed, latencyMs, tokens, costUsd, duplicateActions }) =>
      ({ key, completed, latencyMs, tokens, costUsd, duplicateActions }));
    expect(compareTrials(legacy, rows).baseline.metrics).toMatchObject({
      measuredTrials: 0,
      model: { draftGrade: { passed: 0, known: 0 } },
    });
  } finally {
    await pool.end();
  }
}, 30000);

it.skipIf(!connectionString)("counts refusals separately from receipt delivery and does not invent missing evidence", async () => {
  const pool = new Pool({ connectionString });
  try {
    let first = true;
    const rows = await runSuite(pool, async (request) => {
      const latest = request.messages.at(-1);
      if (first) {
        first = false;
        return { message: { role: "assistant", content: "", toolCalls: [{
          id: "untrusted", name: "private_tool", arguments: '{"secret":"secret"}',
        }] } };
      }
      if (latest?.role === "tool" && latest.toolCallId === "untrusted")
        return { message: { role: "assistant", content: "The order was shipped.", toolCalls: [] } };
      if (latest?.role === "user" && latest.content.includes("skis"))
        return { message: { role: "assistant", content: "Summit Pro X Skis are in stock.", toolCalls: [] } };
      return recordedSupport(request);
    });
    expect(rows[0]?.metrics?.turns[0]).toMatchObject({
      execution: { calls: 2, paired: 2, invocations: 1, verified: 1, expectedReceipt: true },
      control: { rejectedCalls: 1, rejectedDrafts: 1, unoffered: 1, blocked: 1 },
      context: { exchanges: 2, feedback: 2 },
    });
    expect(rows[1]?.metrics?.turns[0]).toMatchObject({
      model: { requested: false },
      execution: { invocations: 0, verified: 0, expectedReceipt: false },
      context: { feedback: 0, exchanges: 0, priorExchange: null },
    });
    expect(JSON.stringify(rows)).not.toMatch(/private_tool|secret|untrusted/);
    expect(summarize(rows).metrics.control.blockedUnoffered).toEqual({ passed: 1, known: 1 });
    expect(summarize(rows).metrics.execution.expectedReceipt).toEqual({ passed: 11, known: 12 });
  } finally {
    await pool.end();
  }
}, 30000);

it("checks actual input, tool feedback and fixture evidence independently of a plausible journal", async () => {
  const call = { id: "old", name: "lookup_order", arguments: "{}" };
  const message = { role: "assistant", content: "", toolCalls: [call] } as const;
  const state = runSchema.parse({
    journal: [{
      message, goalVersion: 1, inputSeq: 1, superseded: false, elapsedMs: 42,
      operations: [{
        operationId: crypto.randomUUID(), call, attempts: 1, status: "done",
        result: JSON.stringify({ kind: "service_unavailable", tool: "lookup_order" }),
      }],
    }],
  });
  const measured = observeSupportTurn(async (request) => {
    if (request.messages.length > 1) throw Error("provider unreachable");
    return { message: { role: "assistant", content: "", toolCalls: [call] } };
  }, async () => { throw Error("fixture should never run"); });
  await measured.decide({ messages: [{ role: "user", content: "stale" }], tools: [] });
  await expect(measured.decide({
    messages: [
      { role: "user", content: "current" },
      { ...message, toolCalls: [call] },
      { role: "tool", toolCallId: "old", content: "invented" },
    ], tools: [],
  })).rejects.toThrow("unreachable");
  const metrics = measured.measure(state, { id: "order-outage", turns: ["current"] }, 0, undefined, "failed", undefined);
  expect(metrics).toMatchObject({
    context: { activeInput: 1, requests: 2, feedback: 0, exchanges: 1, offered: false },
    execution: { paired: 1, invocations: 0, expectedReceipt: false },
    control: { terminal: "failed", blocked: 0, unoffered: 1 },
    publication: { changed: null, kind: null, reason: null },
  });
});
