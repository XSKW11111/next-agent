import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { deliver, enqueue, lockFamily, publish, transaction, type Lease } from "./store";
import { reserveChild } from "./budget";
import type { Operation } from "./contracts";
import { reservedCall, type RunState } from "./state";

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

export async function activity(db: PoolClient, lease: Lease) {
  const result = await db.query(
    `select request_id as "requestId",child_id as "childId",assignment,outcome,tool_call_id as "callId"
 from agent_requests where parent_turn=$1 and goal_version=$2 order by child_turn`,
    [lease.id, lease.goal_version],
  );
  return z
    .array(
      z.object({
        requestId: z.uuid(),
        childId: z.uuid(),
        assignment: z.string(),
        outcome: z.string().nullable(),
        callId: z.string(),
      }),
    )
    .parse(result.rows);
}

export async function assignmentFor(db: PoolClient, lease: Lease) {
  const result = await db.query(
    `select c.document as "scopeKey",r.assignment,t.status
 from agent_children c join agent_requests r using(child_id)
 join agent_turns t on t.id=r.parent_turn and t.goal_version=r.goal_version
 where r.child_turn=$1 and c.child_id=$2 and r.root_id=$3 and r.outcome is null
 and t.status in ('ready','running','waiting')`,
    [lease.id, lease.session_id, lease.root_id],
  );
  return z.object({ scopeKey: z.string().nullable(), assignment: z.string() }).optional().parse(result.rows[0]);
}

export async function requestFor(db: PoolClient, lease: Lease, id: string) {
  const rows = await db.query(
    "select * from agent_requests where root_id=$1 and parent_turn=$2 and goal_version=$3 and request_id=$4",
    [lease.root_id, lease.id, lease.goal_version, id],
  );
  return childRequest.optional().parse(rows.rows[0]);
}

type Assignment = {
  stageId: string;
  scopeKey: string | null;
  task: string;
  criteria: string[];
  description?: string;
  childId?: string;
  progress: string;
  granted(requestId: string): void;
};

export async function delegate(
  db: PoolClient,
  lease: Lease,
  state: RunState,
  operation: Operation,
  authorize: () => Promise<Assignment | undefined>,
) {
  if (lease.root_id !== lease.session_id || state.goalVersion !== lease.goal_version) return undefined;
  const existing = await db.query(
    "select * from agent_requests where operation_id=$1 and parent_turn=$2 and root_id=$3 and goal_version=$4",
    [operation.operationId, lease.id, lease.root_id, lease.goal_version],
  );
  if (existing.rowCount) return childRequest.parse(existing.rows[0]);
  if (reservedCall(state, operation.call.id)) return undefined;
  const input = await authorize();
  if (!input) return undefined;
  const childId = input.childId ?? crypto.randomUUID();
  await db.query("savepoint delegation");
  if (input.childId) {
    const known = await db.query(
      `update agent_children c set idle_since=null,expires_at=null,expired_at=null
       from agent_sessions s where c.child_id=$1 and c.root_id=$2 and s.id=c.child_id and not s.closed
       and c.document is not distinct from $3 and not exists(
         select from agent_requests r where r.child_id=c.child_id and r.parent_turn=$4 and r.goal_version<>$5)`,
      [childId, lease.root_id, input.scopeKey, lease.id, lease.goal_version],
    );
    if (!known.rowCount) {
      await db.query("release savepoint delegation");
      return undefined;
    }
  } else {
    await db.query(
      "insert into agent_sessions(id,root_id,owner_hash) select $1,id,owner_hash from agent_sessions where id=$2 and not closed",
      [childId, lease.root_id],
    );
    await db.query("insert into agent_children(child_id,root_id,purpose,document) values ($1,$2,$3,$4)", [
      childId,
      lease.root_id,
      input.task,
      input.scopeKey,
    ]);
  }
  const requestId = crypto.randomUUID();
  const { turnId } = await enqueue(
    db,
    childId,
    requestId,
    input.description
      ? JSON.stringify({ task: input.task, criteria: input.criteria, assignment: input.description })
      : input.task,
  );
  if (!(await reserveChild(db, lease.id, turnId))) {
    await db.query("rollback to savepoint delegation");
    await db.query("release savepoint delegation");
    return undefined;
  }
  await db.query("release savepoint delegation");
  const result = await db.query(
    `insert into agent_requests(request_id,operation_id,tool_call_id,root_id,parent_turn,goal_version,assignment,child_id,child_turn)
 values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
    [
      requestId,
      operation.operationId,
      operation.call.id,
      lease.root_id,
      lease.id,
      lease.goal_version,
      input.stageId,
      childId,
      turnId,
    ],
  );
  input.granted(requestId);
  await publish(db, lease.root_id, lease.id, "progress", input.progress);
  return childRequest.parse(result.rows[0]);
}
