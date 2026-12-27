import type { PoolClient } from "pg";
import { z } from "zod";
import { enqueue, publish, type Lease } from "../../harness/store";
import { childRequest } from "../../harness/child-directory";
import { reserveChild } from "../../harness/budget";
import { documentId, parseArguments } from "./documents";
import type { Operation } from "../../harness/contracts";
import { reservedCall } from "../../harness/state";
import type { Plan, RunState } from "./state";
import { readyStages } from "./plan";

const entry = z.object({
  childId: z.uuid(),
  purpose: z.string(),
  document: documentId,
  priorReview: z.boolean(),
  phase: z.enum(["active", "idle", "expired"]),
});

export async function directory(db: PoolClient, lease: Lease) {
  const rows = await db.query(
    `select c.child_id as "childId", c.purpose,c.document,
 exists(select from agent_requests r join agent_turns t on t.id=r.parent_turn and t.goal_version=r.goal_version
   where r.child_id=c.child_id and r.parent_turn<>$2 and r.outcome='completed'
   and jsonb_array_length(r.evidence)>0) as "priorReview",
 case when c.idle_since is null then 'active' when c.expires_at<=clock_timestamp() then 'expired' else 'idle' end as phase
 from agent_children c join agent_sessions s on s.id=c.child_id
 where c.root_id=$1 and not s.closed and not exists(
 select from agent_requests r where r.child_id=c.child_id and r.parent_turn=$2 and r.goal_version<>$3)
 order by s.id`,
    [lease.root_id, lease.id, lease.goal_version],
  );
  return z.array(entry).parse(rows.rows);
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

const source = z.object({ kind: z.literal("review.source"), document: documentId, childId: z.uuid() });

export function citedReviewer(state: RunState, document: string) {
  for (let index = state.turnStart - 1; index >= 0; index--) {
    const message = state.history[index];
    if (message?.role !== "runtime") continue;
    const receipt = source.safeParse(parseArguments(message.content));
    if (receipt.success && receipt.data.document === document) return receipt.data.childId;
  }
}

export function canRecontact(state: RunState, agent: z.infer<typeof entry>) {
  const cited = citedReviewer(state, agent.document);
  return !cited || (agent.priorReview && agent.childId === cited);
}

export function canMessage(
  stage: Plan["stages"][number],
  agent: z.infer<typeof entry>,
  assigned: Awaited<ReturnType<typeof activity>>,
  state: RunState,
) {
  if (stage.assignee === "parent" || stage.document !== agent.document) return false;
  const existing = assigned.filter((request) => request.assignment === stage.id && request.outcome !== "failed");
  if (!existing.length) return !stage.freshReviewer && canRecontact(state, agent);
  if (!existing.some((request) => request.childId === agent.childId)) return false;
  for (let i = state.history.length - 1; i >= state.turnStart; i--) {
    const message = state.history[i];
    if (message?.role === "user") break;
    if (message?.role === "tool" && existing.some((request) => request.callId === message.toolCallId))
      return false;
  }
  return true;
}

export function needsNewReviewer(
  stage: Plan["stages"][number],
  agents: Awaited<ReturnType<typeof directory>>,
  state: RunState,
) {
  if (stage.assignee === "parent" || !stage.document) return false;
  if (stage.freshReviewer) return true;
  return !citedReviewer(state, stage.document) &&
    !agents.some((agent) => agent.priorReview && agent.document === stage.document);
}

export async function assignmentFor(db: PoolClient, lease: Lease) {
  const result = await db.query(
    `select c.document,r.assignment,t.status
 from agent_children c join agent_requests r using(child_id)
 join agent_turns t on t.id=r.parent_turn and t.goal_version=r.goal_version
 where r.child_turn=$1 and c.child_id=$2 and r.root_id=$3 and r.outcome is null
 and t.status in ('ready','running','waiting')`,
    [lease.id, lease.session_id, lease.root_id],
  );
  return z.object({ document: documentId, assignment: z.string() }).optional().parse(result.rows[0]);
}

export async function requestFor(db: PoolClient, lease: Lease, id: string) {
  const rows = await db.query(
    "select * from agent_requests where root_id=$1 and parent_turn=$2 and goal_version=$3 and request_id=$4",
    [lease.root_id, lease.id, lease.goal_version, id],
  );
  return childRequest.optional().parse(rows.rows[0]);
}

export async function reserve(
  db: PoolClient,
  lease: Lease,
  state: RunState,
  operation: Operation,
  input:
    | { stageId: string; document: z.infer<typeof documentId>; task: string }
    | { childId: string; message: string; stageId?: string },
) {
  const existing = await db.query(
    "select * from agent_requests where operation_id=$1 and parent_turn=$2 and root_id=$3 and goal_version=$4",
    [operation.operationId, lease.id, lease.root_id, lease.goal_version],
  );
  if (existing.rowCount) return childRequest.parse(existing.rows[0]);
  if (reservedCall(state, operation.call.id)) return undefined;
  const available = readyStages(state);
  const stage = input.stageId
    ? available.find((candidate) => candidate.id === input.stageId)
    : available.length === 1
      ? available[0]
      : undefined;
  if (
    !stage?.document ||
    ("document" in input && input.document !== stage.document) ||
    state.goalVersion !== lease.goal_version
  )
    return undefined;
  if ("document" in input) {
    if (!needsNewReviewer(stage, await directory(db, lease), state)) return undefined;
    const grants = state.delegations.filter((grant) => grant.active && grant.stageId === stage.id);
    if (grants.length) {
      const assigned = await db.query(
        "select from agent_requests where parent_turn=$1 and request_id=any($2::uuid[]) and outcome is distinct from 'failed'",
        [lease.id, grants.map((grant) => grant.requestId)],
      );
      if (assigned.rowCount) return undefined;
    }
  }
  const childId = "childId" in input ? input.childId : crypto.randomUUID();
  if ("childId" in input) {
    const known = (await directory(db, lease)).find((entry) => entry.childId === childId);
    const assigned = (await activity(db, lease)).filter((request) =>
      state.delegations.some((grant) => grant.active && grant.requestId === request.requestId),
    );
    if (!known || !canMessage(stage, known, assigned, state)) return undefined;
    await db.query("savepoint delegation");
    await db.query(
      "update agent_children set idle_since=null,expires_at=null,expired_at=null where child_id=$1",
      [childId],
    );
  } else {
    await db.query("savepoint delegation");
    await db.query(
      "insert into agent_sessions(id,root_id,owner_hash) select $1,id,owner_hash from agent_sessions where id=$2 and not closed",
      [childId, lease.root_id],
    );
    await db.query("insert into agent_children(child_id,root_id,purpose,document) values ($1,$2,$3,$4)", [
      childId,
      lease.root_id,
      input.task,
      input.document,
    ]);
  }
  const requestId = crypto.randomUUID();
  const { turnId } = await enqueue(
    db,
    childId,
    requestId,
    JSON.stringify({
      task: "task" in input ? input.task : input.message,
      criteria: stage.criteria,
      assignment: stage.description,
    }),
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
      stage.id,
      childId,
      turnId,
    ],
  );
  state.delegations.push({
    requestId,
    stageId: stage.id,
    document: stage.document,
    callId: operation.call.id,
    active: true,
  });
  await publish(db, lease.root_id, lease.id, "progress", "Delegated a review");
  return childRequest.parse(result.rows[0]);
}
