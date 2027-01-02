import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capabilities, context, drainInputs } from "./context";
import type { Runtime } from "./extension";
import { advance, enqueue, transaction } from "./store";
import { runSchema } from "./state";

it("pins the active request and steering before older tool exchanges, preserving pairs", () => {
  const state = runSchema.parse({
    history: [
      { role: "user", content: "Compare A and B" },
      { role: "assistant", content: "", toolCalls: [{ name: "read", id: "a", arguments: "{}" }] },
      { role: "tool", toolCallId: "a", content: "evidence ".repeat(700) },
      { role: "user", content: "Use C instead" },
      { role: "assistant", content: "", toolCalls: [{ name: "read", id: "c", arguments: "{}" }] },
      { role: "tool", toolCallId: "c", content: "C#1" },
    ],
  });
  const scope = { tools: [], instructions: "Use facts." };
  expect(context(state, scope, 250)?.messages.slice(1)).toEqual([state.history[0], ...state.history.slice(3)]);
  expect(context(state, scope, 1)).toBeUndefined();
});

it("keeps the default failure summary free of domain instructions", () => {
  const state = runSchema.parse({
    previousTurnFailed: true, history: [{ role: "user", content: "What happened?" }],
  });
  const response = context(state, { tools: [], instructions: "Answer the user." });
  expect(response?.messages[0]?.content).toContain("preceding turn failed");
  expect(response?.messages[0]?.content).not.toMatch(/review|handoff|document|verbatim/i);
});

it("preserves validated pending work and publication status when reloading a checkpoint", () => {
  const pendingAction = {
    kind: "review", id: crypto.randomUUID(), sessionId: crypto.randomUUID(),
    originTurnId: crypto.randomUUID(), goalVersion: 2,
  };
  const publication = { kind: "accepted", reason: "answered" };
  expect(runSchema.parse({ pendingAction, publication })).toMatchObject({ pendingAction, publication });
  expect(runSchema.safeParse({ pendingAction: { ...pendingAction, goalVersion: 0 } }).success).toBe(false);
  expect(runSchema.safeParse({ publication: { ...publication, kind: "unknown" } }).success).toBe(false);
});

const connectionString = process.env.AGENT_TEST_DATABASE_URL;
describe.skipIf(!connectionString)("pending action transfer", () => {
  const schema = "pending_" + crypto.randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
  const runtime: Runtime = {
    instructions: "Answer the user.",
    tools: [],
    async read() { throw Error("unexpected read"); },
    async decide() { throw Error("unexpected decision"); },
  };

  beforeAll(async () => {
    await pool.query("create schema " + schema);
    await pool.query(await readFile("supabase/migrations/20261227000000_agent.sql", "utf8"));
  });
  afterAll(async () => {
    await pool.query("drop schema " + schema + " cascade");
    await pool.end();
  });

  it.each(["current", "failed", "stale", "wrong session", "wrong goal", "cancelled", "steered", "queued"])(
    "accepts only a fresh prompt after a successful turn (%s)",
    async (scenario) => transaction(pool, async (db) => {
      const sessionId = crypto.randomUUID();
      await db.query("insert into agent_sessions(id,root_id,owner_hash) values($1,$1,$2)", [sessionId, "a".repeat(64)]);
      const prior = await enqueue(db, sessionId, crypto.randomUUID(), "What can I do?");
      const pendingAction = {
        id: crypto.randomUUID(), kind: "action",
        sessionId: scenario === "wrong session" ? crypto.randomUUID() : sessionId,
        originTurnId: scenario === "stale" ? crypto.randomUUID() : prior.turnId,
        goalVersion: scenario === "wrong goal" ? 1 : 2,
      };
      const previous = { failed: scenario === "failed", pendingAction, goalVersion: 2 };
      const reply = () => enqueue(db, sessionId, crypto.randomUUID(), "yes");
      const queued = scenario === "queued" ? await reply() : undefined;
      await db.query("update agent_turns set status='done',state=$2,goal_version=2 where id=$1", [prior.turnId, previous]);
      if (queued) await advance(db, sessionId);
      if (scenario === "cancelled")
        await db.query("insert into agent_turns(session_id,status) values ($1,'cancelled')", [sessionId]);
      const { turnId } = queued ?? await reply();
      const state = runSchema.parse({});
      const lease = {
        id: turnId, session_id: sessionId, root_id: sessionId, epoch: 1, version: 0,
        input_seq: 1, cursor_seq: 0, goal_version: 1, state: {},
      };
      await drainInputs(db, lease, state, runtime);
      expect((await capabilities(db, lease, state, runtime)).tools).toEqual([]);
      if (scenario === "steered") {
        expect(state.pendingAction).toEqual(pendingAction);
        await db.query("insert into agent_inbox(session_id,turn_id,request_id,payload,seq) values($1,$2,$3,$4,2)",
          [sessionId, turnId, crypto.randomUUID(), { kind: "user", text: "wait", changeGoal: false }]);
        lease.input_seq++;
        await drainInputs(db, lease, state, runtime);
      }
      expect(state.pendingAction).toEqual(scenario === "current" ? pendingAction : undefined);
    }),
  );
});
