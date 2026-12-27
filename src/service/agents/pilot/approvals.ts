import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { approvalCard, approvalDecision, handoffDetails, handoffReceipt } from "../../../domain/approval";
import { advanceHandoff } from "./approval-graph";
import { deliver, lockFamily, publish, transaction, type Lease } from "../../harness/store";
import { documentId, parseArguments, readDocument } from "./documents";
import type { Extension } from "../../harness/extension";
import type { Operation } from "../../harness/contracts";
import type { RunState } from "../../harness/state";

const tool = {
  name: "request_handoff",
  description:
    "Request a synthetic support handoff for demo order DEMO-1 only. Set refundCents to 0 for support alone. Requires a separate human decision. Use alone after all reviews finish.",
  parameters: z.toJSONSchema(handoffDetails),
};

async function propose(db: PoolClient, lease: Lease, operation: Operation) {
  const input = handoffDetails.safeParse(parseArguments(operation.call.arguments));
  if (!input.success) return { text: "Unsupported handoff details", evidenceRefs: [] };
  const outstanding = await db.query(
    "select from agent_approvals where session_id=$1 and phase in ('dispatched','confirmed','unresolved')",
    [lease.session_id],
  );
  if (outstanding.rowCount)
    return {
      text: "This demo order already has a dispatched handoff. Review the prior decision.",
      evidenceRefs: [],
    };
  const { expiresAt } = z
    .object({ expiresAt: z.date() })
    .parse((await db.query("select clock_timestamp()+interval '5 minutes' as \"expiresAt\"")).rows[0]);
  const card = {
    ...input.data,
    operationId: operation.operationId,
    turnId: lease.id,
    goalVersion: lease.goal_version,
    expiresAt: expiresAt.toISOString(),
  };
  const graph = await advanceHandoff(card);
  if (graph.decision || graph.outcome) throw Error("Expected approval interrupt");
  await db.query(
    `insert into agent_approvals(operation_id,session_id,turn_id,goal_version,input_seq,details,expires_at,checkpoint,phase)
     values($1,$2,$3,$4,$5,$6,$7,$8,'pending')`,
    [
      operation.operationId,
      lease.session_id,
      lease.id,
      lease.goal_version,
      lease.input_seq,
      card,
      card.expiresAt,
      graph.snapshot,
    ],
  );
  await publish(db, lease.session_id, lease.id, "approval", JSON.stringify(card));
  return {
    text: JSON.stringify({ operationId: operation.operationId, status: "pending human review" }),
    evidenceRefs: [],
    parkFor: operation.operationId,
  };
}

const pending = z.object({
  card: approvalCard,
  checkpoint: z.unknown(),
  phase: z.enum(["pending", "dispatched"]),
  fresh: z.boolean(),
  addressed: z.boolean(),
  expired: z.boolean(),
});

async function load(db: PoolClient, sessionId: string, operationId: string) {
  const result = await db.query(
    `select a.details as card,a.checkpoint,a.phase,
      t.status='waiting' and t.waiting_for=a.operation_id::text and t.goal_version=a.goal_version
      and t.input_seq=a.input_seq and t.session_id=a.session_id as fresh,
      t.status in ('ready','running','waiting') and t.goal_version=a.goal_version
      and t.session_id=a.session_id as addressed,
      a.expires_at<=clock_timestamp() as expired
    from agent_approvals a join agent_turns t on t.id=a.turn_id
    where a.session_id=$1 and a.operation_id=$2 and a.phase in ('pending','dispatched') for update of a`,
    [sessionId, operationId],
  );
  return pending.optional().parse(result.rows[0]);
}

async function settle(db: PoolClient, sessionId: string, request: z.infer<typeof pending>, resume: string) {
  const { card } = request;
  const graph = await advanceHandoff(card, request.checkpoint, resume);
  if (!graph.outcome) throw Error("Missing handoff result");
  const result = { ...card, outcome: graph.outcome };
  await db.query("update agent_approvals set phase=$2,checkpoint=$3 where operation_id=$1", [
    card.operationId,
    graph.outcome,
    graph.snapshot,
  ]);
  await publish(db, sessionId, card.turnId, "resolution", JSON.stringify(result));
  // Steering invalidates an unspent decision. After dispatch, the receipt
  // belongs to the active turn and goal even when its input cursor advances.
  if (request.phase === "dispatched" ? request.addressed : request.fresh) {
    const delivered = await deliver(db, sessionId, card.turnId, card.operationId, {
      kind: "handoff.result",
      ...result,
    });
    if (!delivered) throw Error("Handoff return address lost");
  }
}

export async function decideApproval(
  pool: Pool,
  owner: string,
  sessionId: string,
  input: z.infer<typeof approvalDecision>,
) {
  const { decision, ...card } = approvalDecision.parse(input);
  return transaction(pool, async (db) => {
    const root = await lockFamily(db, sessionId);
    if (!root || root.id !== sessionId || root.closed || root.owner_hash !== owner) return false;
    const request = await load(db, sessionId, card.operationId);
    if (
      !request ||
      request.phase !== "pending" ||
      !request.fresh ||
      request.expired ||
      !isDeepStrictEqual(request.card, card)
    )
      return false;
    if (decision === "decline") {
      await settle(db, sessionId, request, decision);
      return true;
    }
    const graph = await advanceHandoff(card, request.checkpoint, decision);
    if (graph.decision !== "approve" || graph.outcome) throw Error("Expected effect interrupt");
    // This simulator can commit its receipt atomically with dispatch. An
    // interrupted worker can only inspect the receipt, never repeat the effect.
    const dispatch = await db.query(
      `update agent_approvals set phase='dispatched',checkpoint=$2
       where operation_id=$1 and phase='pending' and expires_at>clock_timestamp() returning operation_id`,
      [card.operationId, graph.snapshot],
    );
    if (!dispatch.rowCount) return false;
    await db.query("insert into agent_synthetic_receipts(operation_id,details) values($1,$2)", [
      card.operationId,
      card,
    ]);
    await publish(db, sessionId, card.turnId, "dispatch", JSON.stringify(card));
    return true;
  });
}

export async function recoverApproval(pool: Pool) {
  await transaction(pool, async (db) => {
    const candidate = await db.query(
      `select a.session_id,a.operation_id from agent_approvals a
      join agent_sessions s on s.id=a.session_id join agent_turns t on t.id=a.turn_id
      where a.phase='dispatched' or (a.phase='pending' and
        (a.expires_at<=clock_timestamp() or s.closed or t.status<>'waiting'
        or t.waiting_for is distinct from a.operation_id::text or t.goal_version<>a.goal_version or t.input_seq<>a.input_seq))
      order by a.expires_at limit 1 for update of s skip locked`,
    );
    if (!candidate.rowCount) return;
    const { session_id, operation_id } = z
      .object({ session_id: z.uuid(), operation_id: z.uuid() })
      .parse(candidate.rows[0]);
    const request = await load(db, session_id, operation_id);
    if (!request) return;
    if (request.phase === "pending") {
      await settle(db, session_id, request, request.fresh && request.expired ? "expired" : "revoked");
      return;
    }
    const receipt = await db.query(
      "select from agent_synthetic_receipts where operation_id=$1 and details=$2",
      [operation_id, request.card],
    );
    await settle(db, session_id, request, receipt.rowCount === 1 ? "confirmed" : "unresolved");
  });
}

function isHandoffReport(sentence: string) {
  const text = sentence.replace(/[*_`]/g, "").trim().replace(/^[-+]\s*/, "");
  const status = text.replace(/^(?:status|outcome):\s*/i, "");
  return (
    /\b(?:handoff|refund(?:s|ed|ing)?|reimbursed|credited)\b|\boperation id:/i.test(text) ||
    /\b(?:pending|awaiting) (?:the )?human (?:approval|review|decision)\b/i.test(text) ||
    /^(?:pending|awaiting|waiting for) (?:approval|review|a decision)\b/i.test(status) ||
    /^(?:done|confirmed|declined|expired|revoked|unresolved|pending)?[.!]?$/i.test(status)
  );
}

function otherAnswers(state: RunState, proposal: string) {
  // A single user message can request both a handoff and an independent answer.
  const answer = proposal
    .split("\n")
    .map((line) =>
      line
        .split(/(?<=[.!?])(?=\s)/)
        .filter((sentence) => !isHandoffReport(sentence))
        .join("")
        .trimEnd(),
    )
    .join("\n")
    .trim();

  // If a discarded claim shared a sentence with a citation, recover its facts
  // only from evidence still in scope for this goal.
  const references = new Set(
    state.plan?.stages.flatMap(
      (stage) => stage.citations ?? stage.evidence.flatMap((id) => state.evidence[id] ?? []),
    ) ?? Object.values(state.evidence).flat(),
  );
  const recovered = documentId.options
    .filter((id) => references.has(id + "#1") && proposal.includes(id + " §1") && !answer.includes(id + " §1"))
    .map((id) => readDocument(id).text);
  return [...recovered, answer].join("\n").trim();
}

function presentHandoff(lease: Lease, state: RunState, proposal: string) {
  const turn = state.history.slice(state.turnStart);
  // Only consume() can add a verified receipt. Previous goals can still be in history.
  for (const message of turn.reverse()) {
    if (message.role !== "runtime") continue;
    const receipt = handoffReceipt.safeParse(parseArguments(message.content));
    if (
      !receipt.success ||
      receipt.data.turnId !== lease.id ||
      receipt.data.goalVersion !== lease.goal_version
    )
      continue;
    const status = "Synthetic handoff: " + receipt.data.outcome + ".";
    const report = /^(?:the )?(?:simulated|synthetic) handoff(?: was| is| has been|:)? (\w+)[.!]?$/i.exec(proposal.trim());
    if (report?.[1]?.toLowerCase() === receipt.data.outcome) return proposal;
    const answer = otherAnswers(state, proposal);
    const text = answer ? status + "\n\n" + answer : status;
    if (text !== proposal) {
      state.publication = { kind: answer ? "corrected" : "fallback", reason: "handoff_receipt" };
    }
    return text;
  }
  return proposal;
}

export function withApprovals(base?: Extension): Extension {
  return {
    planning: base?.planning,
    history: base?.history,
    isReceipt(content) {
      return handoffReceipt.safeParse(parseArguments(content)).success || base?.isReceipt?.(content) === true;
    },
    async sweep(pool) {
      await recoverApproval(pool);
      await base?.sweep?.(pool);
    },
    async prepare(db, lease, state) {
      const scope = (await base?.prepare(db, lease, state)) ?? { tools: [], instructions: "" };
      if (lease.root_id !== lease.session_id) return scope;
      return {
        ...scope,
        tools: [...scope.tools, tool],
        instructions:
          scope.instructions +
          "\nOnly request_handoff on explicit request. Wait for handoff.result. Report simulated outcomes only. Never retry unresolved effects.",
      };
    },
    async intercept(db, lease, state, operation) {
      if (operation.call.name !== tool.name) return base?.intercept(db, lease, state, operation);
      if (
        lease.root_id !== lease.session_id ||
        state.journal.at(-1)?.operations.length !== 1 ||
        (await db.query("select from agent_requests where parent_turn=$1 and outcome is null", [lease.id]))
          .rowCount
      )
        return { text: "Request a handoff alone after resolving outstanding work", evidenceRefs: [] };
      return propose(db, lease, operation);
    },
    async consume(db, lease, state, payload) {
      const parsed = handoffReceipt.safeParse(payload);
      if (!parsed.success) return base?.consume(db, lease, state, payload);
      const event = parsed.data;
      if (
        lease.session_id !== lease.root_id ||
        lease.id !== event.turnId ||
        lease.goal_version !== event.goalVersion
      )
        return;
      const saved = await db.query(
        "select from agent_approvals where session_id=$1 and turn_id=$2 and operation_id=$3 and phase=$4",
        [lease.session_id, lease.id, event.operationId, event.outcome],
      );
      if (!saved.rowCount) throw Error("Unknown handoff receipt");
      return { role: "runtime", content: JSON.stringify(event) };
    },
    async finish(db, lease, state, effect) {
      // sweep() may reconcile another family's earlier receipt first. A
      // steering wake-up cannot close this turn before its own receipt arrives.
      if (
        effect.kind === "finish" &&
        lease.session_id === lease.root_id &&
        state.journal.some((batch) => batch.operations.some((operation) => operation.call.name === tool.name))
      ) {
        const outstanding = await db.query(
          `select operation_id from agent_approvals
           where turn_id=$1 and goal_version=$2 and phase='dispatched'`,
          [lease.id, lease.goal_version],
        );
        if (outstanding.rowCount) {
          const { operation_id } = z.object({ operation_id: z.uuid() }).parse(outstanding.rows[0]);
          return { kind: "park", requestId: operation_id };
        }
        effect = { kind: "finish", text: presentHandoff(lease, state, effect.text) };
      }
      return base?.finish(db, lease, state, effect) ?? effect;
    },
  };
}
