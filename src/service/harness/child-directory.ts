import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { deliver, lockFamily, publish, transaction } from "./store";

export const childRequest = z.object({
  request_id: z.uuid(),
  root_id: z.uuid(),
  parent_turn: z.uuid(),
  goal_version: z.int(),
  child_id: z.uuid(),
  child_turn: z.uuid(),
  assignment: z.string(),
  tool_call_id: z.string(),
  outcome: z.enum(["completed", "failed", "cancelled"]).nullable(),
});

export async function settle(
  db: PoolClient,
  childTurn: string,
  outcome: NonNullable<z.infer<typeof childRequest>["outcome"]>,
  summary: string,
  refs: string[],
) {
  // Caller holds the family lock. The compare-and-set and addressed Inbox
  // delivery commit with the terminal state, including a matching wake.
  const result = await db.query(
    `update agent_requests r set outcome=$2,summary=$3,evidence=$4
 from agent_turns parent where r.child_turn=$1 and r.outcome is null and parent.id=r.parent_turn
 and parent.session_id=r.root_id and parent.goal_version=r.goal_version and parent.status in ('ready','running','waiting')
 returning r.*`,
    [childTurn, outcome, summary, JSON.stringify(refs)],
  );
  if (!result.rowCount) return;
  const saved = childRequest.parse(result.rows[0]);
  const receipt = await deliver(db, saved.root_id, saved.parent_turn, saved.request_id, {
    kind: "child.result",
    requestId: saved.request_id,
    goalVersion: saved.goal_version,
  });
  if (!receipt) throw Error("Lost child return address");
  await publish(
    db,
    saved.root_id,
    saved.parent_turn,
    "progress",
    outcome === "completed" ? "Child result received" : "Child stopped",
  );
}

async function cancelTurns(db: PoolClient, sessionId: string) {
  return db.query(
    `update agent_turns set status='cancelled',lease_until=null,waiting_for=null
 where session_id=$1 and status in ('ready','waiting','queued','running') returning id`,
    [sessionId],
  );
}

export async function retire(db: PoolClient, rootId: string, childId: string) {
  const closed = await db.query(
    "update agent_sessions set closed=true where id=$1 and root_id=$2 and id<>root_id",
    [childId, rootId],
  );
  if (!closed.rowCount) return false;
  const cancelled = await cancelTurns(db, childId);
  for (const { id } of z.array(z.object({ id: z.uuid() })).parse(cancelled.rows)) {
    await settle(db, id, "cancelled", "Child closed", []);
  }
  return true;
}

export async function closeSession(pool: Pool, owner: string, sessionId: string) {
  return transaction(pool, async (db) => {
    const root = await lockFamily(db, sessionId);
    if (!root || root.id !== sessionId || root.owner_hash !== owner) return false;
    if (root.closed) return true;
    const active = await db.query(
      "select id from agent_turns where session_id=$1 and status in ('ready','running','waiting')",
      [sessionId],
    );
    const turn = z.object({ id: z.uuid() }).optional().parse(active.rows[0]);
    if (turn) await publish(db, sessionId, turn.id, "failed", "Session closed.");
    await db.query("update agent_sessions set closed=true where root_id=$1", [sessionId]);
    await db.query(
      "update agent_requests set outcome='cancelled',summary='Session closed' where root_id=$1 and outcome is null",
      [sessionId],
    );
    await db.query(
      `update agent_turns set status='cancelled',lease_until=null,waiting_for=null
   where session_id in (select id from agent_sessions where root_id=$1) and status not in('done','cancelled')`,
      [sessionId],
    );
    return true;
  });
}
