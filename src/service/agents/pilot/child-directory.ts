import type { PoolClient } from "pg";
import { z } from "zod";
import type { Lease } from "../../harness/store";
import { activity, delegate } from "../../harness/child-directory";
import { documentId, parseArguments } from "./documents";
import type { Operation } from "../../harness/contracts";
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
 where c.root_id=$1 and c.document is not null and not s.closed and not exists(
 select from agent_requests r where r.child_id=c.child_id and r.parent_turn=$2 and r.goal_version<>$3)
 order by s.id`,
    [lease.root_id, lease.id, lease.goal_version],
  );
  return z.array(entry).parse(rows.rows);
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

export async function reserve(
  db: PoolClient,
  lease: Lease,
  state: RunState,
  operation: Operation,
  input:
    | { stageId: string; document: z.infer<typeof documentId>; task: string }
    | { childId: string; message: string; stageId?: string },
) {
  return delegate(db, lease, state, operation, async () => {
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
    if ("childId" in input) {
      const known = (await directory(db, lease)).find((entry) => entry.childId === input.childId);
      const assigned = (await activity(db, lease)).filter((request) =>
        state.delegations.some((grant) => grant.active && grant.requestId === request.requestId),
      );
      if (!known || !canMessage(stage, known, assigned, state)) return undefined;
    }
    return {
      stageId: stage.id,
      scopeKey: stage.document,
      childId: "childId" in input ? input.childId : undefined,
      task: "task" in input ? input.task : input.message,
      criteria: stage.criteria,
      description: stage.description,
      progress: "Delegated a review",
      granted(requestId) {
        state.delegations.push({
          requestId,
          stageId: stage.id,
          document: documentId.parse(stage.document),
          callId: operation.call.id,
          active: true,
        });
      },
    };
  });
}
