import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { beforeAll, afterAll, expect, it, describe } from "vitest";
import { admit, createSession, events, claim, transition, transaction, deliver } from "./store";

const schema = "harness_" + crypto.randomUUID().replaceAll("-", "");
const connectionString = process.env.AGENT_TEST_DATABASE_URL;
const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
const owner = "a".repeat(64);

describe.skipIf(!connectionString)("durable admission", () => {
  beforeAll(async () => {
    await pool.query("create schema " + schema);
    await pool.query(await readFile("supabase/migrations/20261227000000_agent.sql", "utf8"));
  });
  afterAll(async () => {
    await pool.query("drop schema " + schema + " cascade");
    await pool.end();
  });

  it("enforces RLS on every agent table in the isolated schema", async () => {
    const tables = await pool.query(
      "select relname,relrowsecurity from pg_class where relnamespace=current_schema()::regnamespace and relkind='r' and relname like 'agent_%'",
    );
    expect(tables.rows.length).toBeGreaterThanOrEqual(4);
    for (const row of tables.rows) expect(row.relrowsecurity).toBe(true);
  });

  it("denies impostors, deduplicates, fences stale claims and serializes follow-ups", async () => {
    const sessionId = crypto.randomUUID();
    await createSession(pool, sessionId, owner);
    const request = { sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text: "first" } as const;
    expect(await admit(pool, "b".repeat(64), request)).toEqual({ error: "denied" });
    const first = await admit(pool, owner, request);
    expect(await admit(pool, owner, request)).toEqual(first);
    expect(await admit(pool, owner, { ...request, text: "other" })).toEqual({ error: "conflict" });
    await admit(pool, owner, { ...request, requestId: crypto.randomUUID(), text: "later" });
    const claims = await Promise.all([claim(pool), claim(pool)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const lease = claims.find(Boolean);
    if (!lease) throw Error("no lease");
    expect(await transition(pool, lease, () => ({ kind: "yield" }))).toBe(true);
    expect(await transition(pool, lease, () => ({ kind: "finish", text: "bad" }))).toBe(false);
    const fresh = await claim(pool);
    if (!fresh) throw Error("no new lease");
    expect(fresh.id).toBe(lease.id);
    await transition(pool, fresh, (_, current) => {
      current.cursor_seq = current.input_seq;
      return { kind: "finish", text: "good" };
    });
    expect(
      await admit(pool, owner, {
        ...request,
        requestId: crypto.randomUUID(),
        lane: "next-step",
        targetTurnId: lease.id,
      }),
    ).toEqual({ error: "closed" });
    expect(await events(pool, "b".repeat(64), sessionId, 0)).toBeUndefined();
    expect((await events(pool, owner, sessionId, 0))?.map((e) => e.text)).toEqual(["first", "good", "later"]);
    const later = await claim(pool);
    expect(later?.id).not.toEqual(lease.id);
    if (later)
      await transition(pool, later, (_, current) => {
        current.cursor_seq = current.input_seq;
        return { kind: "finish", text: "later completed" };
      });
  });

  it.each(["before", "after"])("delivers once %s parking", async (when) => {
    const sessionId = crypto.randomUUID();
    await createSession(pool, sessionId, owner);
    await admit(pool, owner, { sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text: "first" });
    const lease = await claim(pool);
    if (!lease) throw Error("no lease");
    const send = () =>
      transaction(pool, (db) => deliver(db, sessionId, lease.id, "r1", { kind: "child.result", requestId: "r1" }));
    if (when === "before") await send();
    await transition(pool, lease, (_, current) => {
      current.cursor_seq = lease.input_seq;
      return { kind: "park", requestId: "r1" };
    });
    if (when === "after") await send();
    await send();
    const next = await claim(pool);
    expect(next?.id).toBe(lease.id);
    expect(next?.input_seq).toBe(2);
    expect(await claim(pool)).toBeUndefined();
    if (next) await transition(pool, next, () => ({ kind: "yield" }));
    await pool.query("update agent_turns set status='cancelled' where id=$1", [lease.id]);
  });
});
