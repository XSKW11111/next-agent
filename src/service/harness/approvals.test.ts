import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withApprovals, decideApproval, recoverApproval } from "./approvals";
import { runStep } from "./driver";
import { admit, createSession, events } from "./store";
import { closeSession } from "./child-directory";
import { approvalCard } from "../../domain/approval";
import { recordedReview, handoffPrompt } from "./recorded-review";
import type { Runtime } from "./extension";

const schema = "approval_" + crypto.randomUUID().replaceAll("-", "");
const connectionString = process.env.AGENT_TEST_DATABASE_URL;
const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
const owner = "a".repeat(64);
const details = { order: "DEMO-1", refundCents: 1200 };
function worker(): Runtime {
  return {
    instructions: "Test simulation",
    tools: [],
    extension: withApprovals(),
    read: async () => {
      throw Error("Unexpected external effect");
    },
    decide: async (request) =>
      recordedReview(request) ?? {
        message: {
          role: "assistant",
          content: request.messages.at(-1)?.role === "user" ? "" : "Done",
          toolCalls:
            request.messages.at(-1)?.role === "user"
              ? [{ id: "call", name: "request_handoff", arguments: JSON.stringify(details) }]
              : [],
        },
      },
  };
}

async function drain() {
  for (let step = 0; step < 12; step++) if (!(await runStep(pool, worker()))) return;
  throw Error("Expected idle worker");
}

async function propose() {
  const sessionId = crypto.randomUUID();
  await createSession(pool, sessionId, owner);
  const receipt = await admit(pool, owner, {
    sessionId,
    requestId: crypto.randomUUID(),
    lane: "next-turn",
    text: handoffPrompt,
  });
  if ("error" in receipt) throw Error(receipt.error);
  await drain();
  const event = (await events(pool, owner, sessionId, 0))?.find((row) => row.kind === "approval");
  if (!event) throw Error("Missing approval");
  return { sessionId, card: approvalCard.parse(JSON.parse(event.text)) };
}

describe.skipIf(!connectionString)("synthetic approval recovery", () => {
  beforeAll(async () => {
    await pool.query("create schema " + schema);
    for (const migration of [
      "000000_agent",
      "000050_agent_budget",
      "000100_agent_children",
      "000200_agent_approvals",
    ]) {
      await pool.query(await readFile("supabase/migrations/20261227" + migration + ".sql", "utf8"));
    }
  });
  afterAll(async () => {
    await pool.query("drop schema " + schema + " cascade");
    await pool.end();
  });

  it("reopens the interrupted graph, commits one synthetic effect and reconciles once after restart", async () => {
    const { sessionId, card } = await propose();
    const decision = { ...card, decision: "approve" as const };
    expect(await decideApproval(pool, "b".repeat(64), sessionId, decision)).toBe(false);
    const otherSession = crypto.randomUUID();
    await createSession(pool, otherSession, owner);
    expect(await decideApproval(pool, owner, otherSession, decision)).toBe(false);
    expect(
      await decideApproval(pool, owner, sessionId, { ...decision, expiresAt: "2040-02-10T10:30:00.000Z" }),
    ).toBe(false);
    expect(await decideApproval(pool, owner, sessionId, { ...decision, refundCents: 1 })).toBe(false);
    expect(await decideApproval(pool, owner, sessionId, { ...decision, turnId: crypto.randomUUID() })).toBe(
      false,
    );
    expect(await decideApproval(pool, owner, sessionId, { ...decision, goalVersion: 2 })).toBe(false);
    expect(
      (
        await Promise.all([
          decideApproval(pool, owner, sessionId, decision),
          decideApproval(pool, owner, sessionId, decision),
        ])
      ).sort(),
    ).toEqual([false, true]);
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.kind).toBe("dispatch");
    const before = await pool.query(
      "select phase,checkpoint->'checkpoint'->>'id' as checkpoint_id from agent_approvals where operation_id=$1",
      [card.operationId],
    );
    expect(before.rows[0]).toMatchObject({ phase: "dispatched", checkpoint_id: expect.any(String) });
    await Promise.all([recoverApproval(pool), recoverApproval(pool)]);
    await drain();
    expect(
      (
        await pool.query(
          "select count(*)::int as total from agent_synthetic_receipts where operation_id=$1",
          [card.operationId],
        )
      ).rows,
    ).toEqual([{ total: 1 }]);
    expect(
      (
        await pool.query(
          "select payload->>'outcome' as outcome from agent_inbox where turn_id=$1 order by seq",
          [card.turnId],
        )
      ).rows,
    ).toEqual([{ outcome: null }, { outcome: "confirmed" }]);
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.kind).toBe("completed");
  });

  it("requires a fresh approval after expiry or replacement and fences closure", async () => {
    for (const change of ["expiry", "goal", "steering", "close"]) {
      const { sessionId, card } = await propose();
      if (change === "expiry")
        await pool.query(
          "update agent_approvals set expires_at=clock_timestamp()-interval '1 second' where operation_id=$1",
          [card.operationId],
        );
      else if (change === "close") await closeSession(pool, owner, sessionId);
      else
        await admit(pool, owner, {
          lane: "next-step",
          targetTurnId: card.turnId,
          sessionId,
          requestId: crypto.randomUUID(),
          text: "Stop",
          changeGoal: change === "goal",
        });
      expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(false);
      await recoverApproval(pool);
      expect(
        (await pool.query("select phase from agent_approvals where operation_id=$1", [card.operationId]))
          .rows,
      ).toEqual([{ phase: change === "expiry" ? "expired" : "revoked" }]);
      expect(
        (await pool.query("select from agent_synthetic_receipts where operation_id=$1", [card.operationId]))
          .rowCount,
      ).toBe(0);
      await drain();
    }
  });

  it("declining never dispatches, and a changed proposal needs a different decision", async () => {
    const { sessionId, card } = await propose();
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "decline" })).toBe(true);
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(false);
    await drain();
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.text).toBe("Synthetic handoff: declined.");
    expect(
      (await pool.query("select from agent_synthetic_receipts where operation_id=$1", [card.operationId]))
        .rowCount,
    ).toBe(0);
    await admit(pool, owner, {
      sessionId,
      lane: "next-turn",
      requestId: crypto.randomUUID(),
      text: "Change refund to 10 dollars",
    });
    const runtime = worker();
    runtime.decide = async ({ messages }) => ({
      message: {
        role: "assistant",
        content: "Done",
        toolCalls:
          messages.at(-1)?.role === "user"
            ? [
                {
                  id: "renew",
                  name: "request_handoff",
                  arguments: JSON.stringify({ ...details, refundCents: 1000 }),
                },
              ]
            : [],
      },
    });
    for (let step = 0; step < 8; step++) if (!(await runStep(pool, runtime))) break;
    const event = (await events(pool, owner, sessionId, 0))?.filter((row) => row.kind === "approval").at(-1);
    if (!event) throw Error("Missing renewal");
    const next = approvalCard.parse(JSON.parse(event.text));
    expect(next.refundCents).toBe(1000);
    expect(next.operationId).not.toBe(card.operationId);
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(false);
    expect(await decideApproval(pool, owner, sessionId, { ...next, decision: "approve" })).toBe(true);
    await drain();
  });

  it("returns an explicit unresolved result when the effect cannot be verified", async () => {
    const { sessionId, card } = await propose();
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(true);
    await pool.query("delete from agent_synthetic_receipts where operation_id=$1", [card.operationId]);
    await drain();
    expect(
      (await pool.query("select phase from agent_approvals where operation_id=$1", [card.operationId])).rows,
    ).toEqual([{ phase: "unresolved" }]);
    expect(
      (await pool.query("select from agent_synthetic_receipts where operation_id=$1", [card.operationId]))
        .rowCount,
    ).toBe(0);
  });
});
