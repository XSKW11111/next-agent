import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Admission } from "./contracts";

export async function transaction<T>(pool: Pool, run: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("begin");
    const value = await run(db);
    await db.query("commit");
    return value;
  } catch (error) {
    try {
      await db.query("rollback");
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "Agent transaction failed");
    }
    throw error;
  } finally {
    db.release();
  }
}

export async function createSession(pool: Pool, sessionId: string, owner: string) {
  await pool.query("insert into agent_sessions(id,root_id,owner_hash) values ($1,$1,$2)", [sessionId, owner]);
}

export async function ownsSession(pool: Pool, owner: string, sessionId: string) {
  const result = await pool.query("select from agent_sessions where id=$1 and root_id=id and owner_hash=$2", [
    sessionId,
    owner,
  ]);
  return result.rowCount === 1;
}

const publicEvent = z.object({
  turnId: z.uuid(),
  seq: z.int().positive(),
  kind: z.enum(["input", "progress", "completed", "failed", "approval", "dispatch", "resolution"]),
  text: z.string(),
});

export async function events(pool: Pool, owner: string, sessionId: string, after: number) {
  return (await replay(pool, owner, sessionId, after))?.events;
}

export async function replay(pool: Pool, owner: string, sessionId: string, after: number) {
  const result = await pool.query(
    `select s.closed,e.turn_id as "turnId", e.seq,e.kind,e.text from agent_sessions s
      left join agent_events e on e.session_id=s.id and e.seq>$3
      where s.id=$1 and s.root_id=s.id and s.owner_hash=$2 order by e.seq limit 201`,
    [sessionId, owner, after],
  );
  if (!result.rowCount) return undefined;
  // Only the final page is terminal. A closed family can still have a long transcript.
  const closed = z.object({ closed: z.boolean() }).parse(result.rows[0]).closed && result.rows.length <= 200;
  const batch = z.array(publicEvent).parse(result.rows.slice(0, 200).filter((row) => row.seq !== null));
  return { events: batch, closed };
}

export async function publish(
  db: PoolClient,
  sessionId: string,
  turnId: string,
  kind: z.infer<typeof publicEvent>["kind"],
  text: string,
) {
  await db.query(
    `with allocated as (
       update agent_sessions set event_seq=event_seq+1 where id=$1 returning event_seq
     ) insert into agent_events(session_id,turn_id,seq,kind,text)
       select $1,$2,event_seq,$3,$4 from allocated`,
    [sessionId, turnId, kind, text],
  );
}

// Every family mutation locks the root before touching a turn, including
// delivery into a different session. Provider I/O always happens outside it.
export async function lockFamily(db: PoolClient, sessionId: string) {
  const result = await db.query(
    `select root.id,root.closed,root.owner_hash from agent_sessions root
      join agent_sessions s on s.root_id=root.id where s.id=$1 for update of root`,
    [sessionId],
  );
  return z
    .object({ id: z.uuid(), closed: z.boolean(), owner_hash: z.string().length(64) })
    .optional()
    .parse(result.rows[0]);
}

const receipt = z.object({ turnId: z.uuid(), seq: z.int().positive() });

async function append(db: PoolClient, sessionId: string, turnId: string, requestId: string, payload: unknown) {
  const result = await db.query(
    `with advanced as (
       update agent_turns set input_seq=input_seq+1,
         goal_version=goal_version+case when $5 then 1 else 0 end
       where id=$2 and session_id=$1 and status in ('ready','running','waiting')
       returning input_seq
     ) insert into agent_inbox(session_id,turn_id,request_id,payload,seq)
       select $1,$2,$3,$4,input_seq from advanced returning turn_id as "turnId",seq`,
    [
      sessionId,
      turnId,
      requestId,
      JSON.stringify(payload),
      typeof payload === "object" && payload !== null && "changeGoal" in payload && payload.changeGoal === true,
    ],
  );
  return receipt.optional().parse(result.rows[0]);
}

export async function enqueue(db: PoolClient, sessionId: string, requestId: string, text: string) {
  const turn = z.object({ id: z.uuid(), status: z.enum(["queued", "ready"]) }).parse(
    (
      await db.query(
        `insert into agent_turns(session_id,status,input_seq)
      select $1,case when exists(select from agent_turns where session_id=$1 and status in ('ready','running','waiting'))
      then 'queued' else 'ready' end,1 returning id,status`,
        [sessionId],
      )
    ).rows[0],
  );
  await db.query("insert into agent_inbox(session_id,turn_id,request_id,payload,seq) values($1,$2,$3,$4,1)", [
    sessionId,
    turn.id,
    requestId,
    { kind: "user", text, changeGoal: false, queued: turn.status === "queued" },
  ]);
  if (turn.status === "ready") await publish(db, sessionId, turn.id, "input", text);
  return { turnId: turn.id, seq: 1 };
}

export async function deliver(
  db: PoolClient,
  sessionId: string,
  turnId: string,
  requestId: string,
  payload: unknown,
) {
  const root = await lockFamily(db, sessionId);
  if (!root || root.closed) return undefined;
  const existing = await db.query(
    'select turn_id as "turnId",seq from agent_inbox where session_id=$1 and request_id=$2',
    [sessionId, requestId],
  );
  if (existing.rowCount) return receipt.parse(existing.rows[0]);
  const result = await append(db, sessionId, turnId, requestId, payload);
  if (result)
    await db.query(
      `update agent_turns set status='ready',waiting_for=null,scheduled_at=clock_timestamp()
       where id=$1 and status='waiting' and waiting_for=$2`,
      [turnId, requestId],
    );
  return result;
}

type AdmissionResult = z.infer<typeof receipt> | { error: "closed" | "denied" | "conflict" };

export async function admit(pool: Pool, owner: string, input: Admission): Promise<AdmissionResult> {
  return transaction(pool, async (db) => {
    const { sessionId, requestId, text } = input;
    const root = await lockFamily(db, sessionId);
    if (!root || root.id !== sessionId || root.owner_hash !== owner) return { error: "denied" };
    const changeGoal = input.lane === "next-step" && input.changeGoal === true;
    const existing = await db.query(
      `select turn_id as "turnId",seq,payload from agent_inbox where session_id=$1 and request_id=$2`,
      [sessionId, requestId],
    );
    if (existing.rowCount) {
      const prior = receipt
        .extend({ payload: z.object({ kind: z.string(), text: z.string(), changeGoal: z.boolean() }) })
        .parse(existing.rows[0]);
      if (
        prior.payload.kind !== "user" ||
        prior.payload.text !== text ||
        prior.payload.changeGoal !== changeGoal ||
        (input.lane === "next-turn" ? prior.seq !== 1 : prior.seq === 1 || prior.turnId !== input.targetTurnId)
      )
        return { error: "conflict" };
      return receipt.parse(prior);
    }
    if (root.closed) return { error: "closed" };
    if (input.lane === "next-turn") return enqueue(db, sessionId, requestId, text);
    const saved = await append(db, sessionId, input.targetTurnId, requestId, { kind: "user", text, changeGoal });
    if (!saved) return { error: "closed" };
    await db.query(
      "update agent_turns set status='ready',waiting_for=null,scheduled_at=clock_timestamp() where id=$1 and status='waiting'",
      [saved.turnId],
    );
    await publish(db, sessionId, saved.turnId, "input", text);
    return saved;
  });
}

const leaseSchema = z.object({
  id: z.uuid(),
  session_id: z.uuid(),
  root_id: z.uuid(),
  epoch: z.int(),
  version: z.int(),
  input_seq: z.int(),
  cursor_seq: z.int(),
  goal_version: z.int(),
  state: z.record(z.string(), z.unknown()),
});
export type Lease = z.infer<typeof leaseSchema>;

export async function claim(pool: Pool, leaseMs = 60000) {
  return transaction(pool, async (db) => {
    const candidate = await db.query(
      `select t.id from agent_turns t join agent_sessions s on s.id=t.session_id
       join agent_sessions root on root.id=s.root_id
       where not root.closed and not s.closed and (t.status='ready' or
         (t.status='running' and t.lease_until<=clock_timestamp()))
       order by t.scheduled_at,t.position limit 1 for update of root skip locked`,
    );
    if (!candidate.rowCount) return undefined;
    const { id } = z.object({ id: z.uuid() }).parse(candidate.rows[0]);
    const result = await db.query(
      `update agent_turns t set status='running',epoch=epoch+1,lease_until=clock_timestamp()+$2*interval '1 millisecond'
       from agent_sessions s where t.id=$1 and t.session_id=s.id and not s.closed
       and (t.status='ready' or (t.status='running' and t.lease_until<=clock_timestamp()))
       returning t.*,s.root_id`,
      [id, leaseMs],
    );
    return leaseSchema.optional().parse(result.rows[0]);
  });
}

export type Effect =
  | { kind: "hold" }
  | { kind: "yield" }
  | { kind: "park"; requestId: string }
  | { kind: "finish" | "fail"; text: string };

export async function advance(db: PoolClient, sessionId: string) {
  const next = await db.query(
    `update agent_turns set status='ready',scheduled_at=clock_timestamp()
     where id=(select id from agent_turns where session_id=$1 and status='queued' order by position limit 1)
     returning id`,
    [sessionId],
  );
  if (!next.rowCount) return;
  const { id } = z.object({ id: z.uuid() }).parse(next.rows[0]);
  const { text } = z
    .object({ text: z.string() })
    .parse(
      (await db.query("select payload->>'text' as text from agent_inbox where turn_id=$1 and seq=1", [id]))
        .rows[0],
    );
  await publish(db, sessionId, id, "input", text);
}

export async function transition(
  pool: Pool,
  lease: Lease,
  apply: (db: PoolClient, current: Lease) => Effect | Promise<Effect>,
) {
  return transaction(pool, async (db) => {
    const root = await lockFamily(db, lease.session_id);
    if (!root || root.closed) return false;
    const result = await db.query(
      `select t.*,s.root_id from agent_turns t join agent_sessions s on t.session_id=s.id
       where t.id=$1 and s.id=$2 and t.epoch=$3 and t.version=$4 and t.status='running'
       and t.lease_until>clock_timestamp() and not s.closed for update of t`,
      [lease.id, lease.session_id, lease.epoch, lease.version],
    );
    if (!result.rowCount) return false;
    const current = leaseSchema.parse(result.rows[0]);
    const effect = await apply(db, current);
    if (effect.kind === "hold") {
      // Persist the intent before external I/O, keeping the same worker fenced.
      await db.query("update agent_turns set state=$2,cursor_seq=$3,version=version+1 where id=$1", [
        current.id,
        current.state,
        current.cursor_seq,
      ]);
      return true;
    }
    const terminal = effect.kind === "finish" || effect.kind === "fail";
    const fresh = current.cursor_seq === current.input_seq;
    const park = effect.kind === "park" && fresh;
    const done = terminal && fresh;
    await db.query(
      `update agent_turns set status=$2,lease_until=null,version=version+1,scheduled_at=clock_timestamp(),
       waiting_for=$3,state=$4,cursor_seq=$5 where id=$1`,
      [
        current.id,
        done ? "done" : park ? "waiting" : "ready",
        park ? effect.requestId : null,
        current.state,
        current.cursor_seq,
      ],
    );
    if (done) {
      await publish(
        db,
        current.session_id,
        current.id,
        effect.kind === "finish" ? "completed" : "failed",
        effect.text,
      );
      await advance(db, current.session_id);
    }
    return true;
  });
}
