import type { PoolClient } from "pg";
import { z } from "zod";
import type { Runtime } from "./extension";
import type { Lease } from "./store";
import type { RunState } from "./state";

export const limits = {
  steps: 64,
  tools: 96,
  revisions: 8,
  retries: 3,
  durationMs: 900000,
  spend: 5,
  reservation: 0.25,
};

const balance = z.object({
  startedAt: z.int(),
  remainingSpend: z.number().nonnegative(),
  steps: z.int().nonnegative(),
  tools: z.int().nonnegative(),
  retries: z.int().nonnegative(),
  revisions: z.int().nonnegative(),
  reservation: z.number().positive(),
  stepLimit: z.int().positive(),
  delegated: z.int().nonnegative(),
  exhausted: z.boolean().default(false),
});
type Balance = z.infer<typeof balance>;

function initial(settings: NonNullable<Runtime["limits"]>): Balance {
  return {
    startedAt: Date.now(),
    remainingSpend: settings.spend,
    steps: 0,
    tools: 0,
    retries: 0,
    revisions: 0,
    reservation: settings.reservation,
    stepLimit: settings.steps,
    delegated: 0,
    exhausted: false,
  };
}

// All writers already hold the same family lock. Delegation debits a step
// and a first generation in the transaction that publishes the receipt.
export async function reserveChild(db: PoolClient, parentTurnId: string, childTurnId: string) {
  const result = await db.query(
    "select budget from agent_turns where id=$1 and budget_turn_id is null for update",
    [parentTurnId],
  );
  if (!result.rowCount) return false;
  const saved = balance.nullable().parse(result.rows[0].budget) ?? initial(limits);
  if (saved.exhausted || saved.remainingSpend < saved.reservation || saved.steps >= saved.stepLimit) return false;
  const child = await db.query(
    `update agent_turns child set budget_turn_id=parent.id,prepaid=true
     from agent_turns parent join agent_sessions root on parent.session_id=root.id
     where child.id=$2 and parent.id=$1 and child.budget_turn_id is null and child.budget is null
      and child.session_id<>root.id and exists(select from agent_sessions s where s.id=child.session_id and s.root_id=root.id)`,
    [parentTurnId, childTurnId],
  );
  if (!child.rowCount) return false;
  saved.remainingSpend -= saved.reservation;
  saved.steps++;
  saved.delegated++;
  await db.query("update agent_turns set budget=$2 where id=$1", [parentTurnId, saved]);
  return true;
}

export async function budgetFor(db: PoolClient, lease: Lease, settings: NonNullable<Runtime["limits"]>) {
  const result = await db.query(
    `select root.id,root.budget,t.prepaid from agent_turns t join agent_turns root on root.id=coalesce(t.budget_turn_id,t.id)
      where t.id=$1 for update of root`,
    [lease.id],
  );
  const record = z
    .object({ id: z.uuid(), budget: balance.nullable(), prepaid: z.boolean() })
    .parse(result.rows[0]);
  if (lease.root_id !== lease.session_id && record.id === lease.id) throw Error("Child budget missing");
  return { id: record.id, shared: record.budget ?? initial(settings), prepaid: record.prepaid };
}

export async function persistBudget(
  db: PoolClient,
  turnId: string,
  book: Awaited<ReturnType<typeof budgetFor>>,
  state: RunState,
) {
  // A delegation may already have debited this row inside dispatch. Update
  // only the difference caused by the local work in this transition.
  const result = await db.query("select budget from agent_turns where id=$1", [book.id]);
  const current = balance.nullable().parse(result.rows[0].budget);
  const shared = book.shared;
  if (current && current.delegated > shared.delegated) {
    const count = current.delegated - shared.delegated;
    shared.steps += count;
    shared.remainingSpend = Math.max(0, shared.remainingSpend - count * shared.reservation);
    shared.delegated = current.delegated;
  }
  await db.query("update agent_turns set budget=$2 where id=$1", [book.id, shared]);
  if (!book.prepaid && turnId !== book.id)
    await db.query("update agent_turns set prepaid=false where id=$1 and prepaid", [turnId]);
  state.remainingSpend = shared.remainingSpend;
}
