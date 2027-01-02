import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withApprovals, decideApproval, recoverApproval } from "./approvals";
import { runStep } from "../../harness/driver";
import { documents } from "./documents";
import { children } from "./children";
import { admit, createSession, events } from "../../harness/store";
import { closeSession } from "../../harness/child-directory";
import { approvalCard } from "../../../domain/approval";
import { recordedReview, handoffPrompt } from "./recorded-review";
import type { Runtime } from "../../harness/extension";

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

async function drain(runtime = worker()) {
  for (let step = 0; step < 12; step++) if (!(await runStep(pool, runtime))) return;
  throw Error("Expected idle worker");
}

async function start(text = handoffPrompt) {
  const sessionId = crypto.randomUUID();
  await createSession(pool, sessionId, owner);
  const receipt = await admit(pool, owner, {
    sessionId,
    requestId: crypto.randomUUID(),
    lane: "next-turn",
    text,
  });
  if ("error" in receipt) throw Error(receipt.error);
  return sessionId;
}

async function propose(text = handoffPrompt) {
  const sessionId = await start(text);
  await drain();
  const event = (await events(pool, owner, sessionId, 0))?.find((row) => row.kind === "approval");
  if (!event) throw Error("Missing approval");
  return { sessionId, card: approvalCard.parse(JSON.parse(event.text)) };
}

async function runWorkerUntil(sessionId: string, kind: "approval" | "completed") {
  if (!connectionString) throw Error("Missing private test database");
  const url = new URL(connectionString);
  url.searchParams.set("options", "-c search_path=" + schema);
  const child = spawn(process.execPath, ["--import", "tsx", "scripts/agent-worker.ts"], {
    env: {
      NODE_ENV: "test",
      PATH: process.env.PATH,
      AGENT_PROFILE: "recorded",
      AGENT_DATABASE_URL: url.href,
    },
    stdio: "ignore",
  });
  const stopped = once(child, "exit");
  try {
    return await vi.waitFor(
      async () => {
        if (child.exitCode !== null) throw Error("Recorded worker exited prematurely");
        const row = (await events(pool, owner, sessionId, 0))?.find((entry) => entry.kind === kind);
        if (!row) throw Error("Missing worker event " + kind);
        return row;
      },
      { timeout: 8000, interval: 50 },
    );
  } finally {
    child.kill("SIGKILL");
    await stopped;
  }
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

  it("publishes the verified outcome while preserving the model's false pending claim in the journal", async () => {
    const { sessionId, card } = await propose();
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(true);
    const content = [
      "The support handoff for **DEMO-1** has been simulated.",
      "",
      "**Outcome:**",
      "*   **Refund Amount:** $12.00 (1,200 cents)",
      "*   **Operation ID:** `" + card.operationId + "`",
      "*   **Status:** Pending human review (superseded by the handoff result)",
      "",
      "The system is now awaiting the human decision to finalize the transaction.",
    ].join("\n");
    await drain({
      ...worker(),
      decide: async () => ({ message: { role: "assistant", content, toolCalls: [] } }),
    });
    const final = (await events(pool, owner, sessionId, 0))?.at(-1);
    expect(final).toMatchObject({ kind: "completed", text: "Synthetic handoff: confirmed." });
    const saved = await pool.query(
      `select state->'journal'->-1->'message'->>'content' as proposal,
              state->'history'->-1->>'content' as published from agent_turns where id=$1`,
      [card.turnId],
    );
    expect(saved.rows).toEqual([{ proposal: content, published: "Synthetic handoff: confirmed." }]);
  });

  it.each([
    ["The simulated handoff was confirmed.", "The simulated handoff was confirmed.", "accepted"],
    ["Your payment has been refunded.", "Synthetic handoff: confirmed.", "fallback"],
    ["The simulated handoff was declined.", "Synthetic handoff: confirmed.", "fallback"],
    ["Two plus two is four. Your refund was issued.", "Synthetic handoff: confirmed.\n\nTwo plus two is four.", "corrected"],
  ])("validates simulated outcomes before publishing %s", async (content, expected, kind) => {
    const { sessionId, card } = await propose();
    await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" });
    await drain({
      ...worker(),
      decide: async () => ({ message: { role: "assistant", content, toolCalls: [] } }),
    });
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.text).toBe(expected);
    const saved = await pool.query("select state->'publication' as decision from agent_turns where id=$1", [card.turnId]);
    expect(saved.rows[0].decision).toMatchObject({ kind });
  });

  it.each([
    ["Two plus two is four. The handoff was confirmed.", "Two plus two is four."],
    ["Two plus two is four. Status: awaiting approval.", "Two plus two is four."],
    ["Two plus two is four.", "Two plus two is four."],
    ["Outcome: four. Status: pending approval.", "Outcome: four."],
    ["Two plus two is four. Atlas is pending review.", "Two plus two is four. Atlas is pending review."],
    [
      "The support handoff for **DEMO-1** has been simulated with a **$12.00 (1200 cents)** refund.\n\n" +
        "**Outcome:** Confirmed (Operation ID: `8be097b3-f17e-4d85-b311-645dfb438b17`)\n\n" +
        "And to answer your math question: **Two plus two is four.**",
      "And to answer your math question: **Two plus two is four.**",
    ],
  ])("retains the independent answer in a single request for %s", async (content, answer) => {
    const { sessionId, card } = await propose(handoffPrompt + " Also tell me what two plus two is.");
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(true);
    await drain({
      ...worker(),
      decide: async () => ({ message: { role: "assistant", content, toolCalls: [] } }),
    });
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.text).toBe(
      "Synthetic handoff: confirmed.\n\n" + answer,
    );
  });

  it.each([
    "Two plus two is four.\n**Status:** Pending human review",
    "Status: awaiting approval. Two plus two is four.",
  ])("retains a separate answer after steering for %s", async (content) => {
    const { sessionId, card } = await propose();
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(true);
    await admit(pool, owner, {
      sessionId,
      lane: "next-step",
      targetTurnId: card.turnId,
      requestId: crypto.randomUUID(),
      text: "Also tell me what two plus two is.",
    });
    await drain({
      ...worker(),
      decide: async () => ({
        message: { role: "assistant", content, toolCalls: [] },
      }),
    });
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.text).toBe(
      "Synthetic handoff: confirmed.\n\nTwo plus two is four.",
    );
  });

  it.each([
    ["The handoff is pending. Atlas delivered in 12 days (A §1).", "Atlas delivered in 12 days (A §1)."],
    [
      "Atlas delivered in 12 days (A §1) and the handoff is pending.",
      "A §1. Pilot Atlas delivered in 12 days, cost $420 and required two reviewers.",
    ],
  ])("retains evidence and unrelated review status for %s", async (proposal, answer) => {
    const { sessionId, card } = await propose();
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(true);
    await admit(pool, owner, {
      sessionId,
      lane: "next-step",
      targetTurnId: card.turnId,
      requestId: crypto.randomUUID(),
      text: "Also report the delivery time for A and label the review status.",
    });
    await drain({
      ...documents,
      extension: withApprovals(children),
      decide: async ({ messages }) => {
        if (messages.at(-1)?.role !== "tool")
          return {
            message: {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "read", name: "read_document", arguments: '{"document":"A"}' }],
            },
          };
        expect(messages.at(-1)?.content).toContain("Atlas delivered in 12 days");
        return {
          message: {
            role: "assistant",
            content: proposal + "\nStatus: review complete.",
            toolCalls: [],
          },
        };
      },
    });
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.text).toBe(
      "Synthetic handoff: confirmed.\n\n" + answer + "\nStatus: review complete.",
    );
  });

  it("does not attach a consumed receipt to a replacement goal", async () => {
    const { sessionId, card } = await propose();
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(true);
    await recoverApproval(pool);
    await runStep(pool, worker());
    await admit(pool, owner, {
      sessionId,
      lane: "next-step",
      targetTurnId: card.turnId,
      requestId: crypto.randomUUID(),
      changeGoal: true,
      text: "Only say hello.",
    });
    await drain({
      ...worker(),
      decide: async () => ({ message: { role: "assistant", content: "Hello.", toolCalls: [] } }),
    });
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.text).toBe("Hello.");
  });

  it("rejects another handoff call in the same turn after confirmation", async () => {
    const { sessionId, card } = await propose();
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(true);
    const runtime = worker();
    runtime.decide = async ({ messages }) => {
      const last = messages.at(-1);
      if (last?.role === "runtime") {
        expect(JSON.parse(last.content)).toEqual({ ...card, kind: "handoff.result", outcome: "confirmed" });
        return {
          message: {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "repeat", name: "request_handoff", arguments: JSON.stringify(details) }],
          },
        };
      }
      expect(last).toEqual({
        role: "tool",
        toolCallId: "repeat",
        content: "This demo order already has a dispatched handoff. Review the prior decision.",
      });
      return { message: { role: "assistant", content: "Done", toolCalls: [] } };
    };
    await drain(runtime);
    const timeline = await events(pool, owner, sessionId, 0);
    expect(timeline?.at(-1)).toMatchObject({ kind: "completed", text: "Synthetic handoff: confirmed." });
    expect(timeline?.filter((event) => event.kind === "approval")).toHaveLength(1);
    expect(timeline?.filter((event) => event.kind === "dispatch")).toHaveLength(1);
  });

  it("restarts with a committed dispatch and answers a same-goal correction from the receipt", async () => {
    const sessionId = await start();
    const event = await runWorkerUntil(sessionId, "approval");
    const card = approvalCard.parse(JSON.parse(event.text));
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(true);
    const question = "Did it go through?";
    const receipt = await admit(pool, owner, {
      sessionId,
      requestId: crypto.randomUUID(),
      lane: "next-step",
      targetTurnId: card.turnId,
      text: question,
    });
    expect(receipt).toEqual({ turnId: card.turnId, seq: 2 });
    const final = await runWorkerUntil(sessionId, "completed");
    expect(
      (
        await pool.query(
          "select payload->>'kind' as kind,payload->>'outcome' as outcome from agent_inbox where turn_id=$1 order by seq",
          [card.turnId],
        )
      ).rows,
    ).toEqual([
      { kind: "user", outcome: null },
      { kind: "user", outcome: null },
      { kind: "handoff.result", outcome: "confirmed" },
    ]);
    expect(final.text).toBe("Synthetic handoff: confirmed.");
    expect(
      (await pool.query("select from agent_synthetic_receipts where operation_id=$1", [card.operationId]))
        .rowCount,
    ).toBe(1);
  }, 20000);

  it("answers a later question from the simulated receipt when the provider failed after dispatch", async () => {
    const { sessionId, card } = await propose();
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(true);
    await drain({
      ...worker(),
      async decide() {
        throw Error("Provider unavailable after dispatch");
      },
    });
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.kind).toBe("failed");
    await admit(pool, owner, {
      sessionId,
      requestId: crypto.randomUUID(),
      lane: "next-turn",
      text: "Did it go through?",
    });
    const runtime = worker();
    const prior: string[] = [];
    await drain({
      ...runtime,
      async decide(request) {
        for (const message of request.messages.slice(0, request.turnStart)) {
          if (message.role === "runtime") prior.push(message.content);
        }
        return runtime.decide(request);
      },
    });
    expect(prior.map((content) => JSON.parse(content))).toEqual([
      { kind: "handoff.result", ...card, outcome: "confirmed" },
    ]);
    const timeline = await events(pool, owner, sessionId, 0);
    expect(timeline?.at(-1)).toMatchObject({ kind: "completed", text: "Synthetic handoff: confirmed." });
    expect(timeline?.filter((event) => event.kind === "dispatch")).toHaveLength(1);
  });

  it("keeps an early steering wake-up from finishing before a backlogged receipt", async () => {
    const { sessionId, card } = await propose();
    expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(true);
    await admit(pool, owner, {
      sessionId,
      lane: "next-step",
      targetTurnId: card.turnId,
      requestId: crypto.randomUUID(),
      text: "Did it go through?",
    });
    const runtime = worker();
    runtime.extension = { ...withApprovals(), sweep: async () => {} };
    for (let step = 0; step < 8; step++) if (!(await runStep(pool, runtime))) break;
    expect(
      (await pool.query("select status,waiting_for from agent_turns where id=$1", [card.turnId])).rows,
    ).toEqual([{ status: "waiting", waiting_for: card.operationId }]);
    await drain();
    const completed = (await events(pool, owner, sessionId, 0))?.filter((row) => row.kind === "completed");
    expect(completed?.map((event) => event.text)).toEqual(["Synthetic handoff: confirmed."]);
  });

  it("records an obsolete dispatch without waking a replacement goal or closed session", async () => {
    for (const changed of ["replacement", "closure"]) {
      const { sessionId, card } = await propose();
      expect(await decideApproval(pool, owner, sessionId, { ...card, decision: "approve" })).toBe(true);
      if (changed === "closure") await closeSession(pool, owner, sessionId);
      else
        await admit(pool, owner, {
          sessionId,
          lane: "next-step",
          targetTurnId: card.turnId,
          changeGoal: true,
          requestId: crypto.randomUUID(),
          text: "Different task",
        });
      await recoverApproval(pool);
      expect(
        (await pool.query("select phase from agent_approvals where operation_id=$1", [card.operationId]))
          .rows,
      ).toEqual([{ phase: "confirmed" }]);
      expect(
        (
          await pool.query("select from agent_inbox where turn_id=$1 and payload->>'kind'='handoff.result'", [
            card.turnId,
          ])
        ).rowCount,
      ).toBe(0);
      await drain();
    }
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
