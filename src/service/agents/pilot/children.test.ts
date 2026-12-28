import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { z } from "zod";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { admit, replay, createSession, claim, transition, transaction } from "../../harness/store";
import { children, liveReviewers } from "./children";
import type { ModelRequest } from "../../harness/contracts";
import { capabilities, context, drainInputs } from "../../harness/context";
import { closeSession } from "../../harness/child-directory";
import { runStep, type Runtime } from "../../harness/driver";
import { comparisonOrder, documents } from "./documents";
import { recordedChildren, recordedReview, comparePrompt, replacePrompt, summaryPrompt, verifyPrompt } from "./recorded-review";
import { pilotAgent } from "./agent";
import { applyPlan } from "./plan";
import { runSchema } from "./state";

const schema = "child_" + crypto.randomUUID().replaceAll("-", "");
const connectionString = process.env.AGENT_TEST_DATABASE_URL;
const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
const owner = "a".repeat(64);

async function start() {
  const sessionId = crypto.randomUUID();
  await createSession(pool, sessionId, owner);
  await admit(pool, owner, { sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text: "compare" });
  const lease = await claim(pool);
  if (!lease) throw Error("no parent");
  const state = runSchema.parse({
    plan: {
      revision: 1,
      goalVersion: 1,
      goal: "compare",
      stages: [
        {
          id: "review",
          document: "B",
          description: "Review B",
          criteria: ["citation"],
          dependsOn: [],
          status: "pending",
          evidence: [],
        },
      ],
    },
  });
  const operationId = crypto.randomUUID();
  const run = {
    operationId,
    status: "pending",
    call: {
      id: "delegate",
      name: "run_agent",
      arguments: JSON.stringify({ stageId: "review", task: "Read B", document: "B" }),
    },
  } as const;
  const result = await transaction(pool, async (db) => {
    const receipt = await children.intercept(db, lease, state, run);
    if (!receipt) throw Error("missing receipt");
    expect(await children.intercept(db, lease, state, run)).toEqual(receipt);
    return z
      .object({ accepted: z.literal(true), childId: z.uuid(), requestId: z.uuid() })
      .parse(JSON.parse(receipt.text));
  });
  expect(result).toEqual({ accepted: true, childId: expect.any(String), requestId: expect.any(String) });
  return { sessionId, lease, state, ...result };
}

it("orders only cited records by the numeric measurements in the source", () => {
  expect(comparisonOrder(new Set(["A#1"]))).toEqual([]);
  expect(comparisonOrder(new Set(["A#1", "C#1"]))).toEqual([
    "Verified source order for the comparison. Fastest to slowest: C, A. Lowest to highest cost: A, C. Use these orders for any comparison.",
  ]);
  expect(comparisonOrder(new Set(["C#1", "B#1"]))).toEqual([
    "Verified source order for the comparison. Fastest to slowest: C, B. Lowest to highest cost: B, C. Use these orders for any comparison.",
  ]);
});

describe.skipIf(!connectionString)("session family", () => {
  beforeAll(async () => {
    await pool.query("create schema " + schema);
    for (const file of [
      "20261227000000_agent",
      "20261227000050_agent_budget",
      "20261227000100_agent_children",
    ])
      await pool.query(await readFile("supabase/migrations/" + file + ".sql", "utf8"));
  });
  afterAll(async () => {
    await pool.query("drop schema " + schema + " cascade");
    await pool.end();
  });
  it("offers only plan resolution following a premature answer with all evidence in hand", async ({ onTestFinished }) => {
    const { sessionId, lease } = await start();
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    const state = runSchema.parse({
      history: [{ role: "user", content: "Review A" }, { role: "system", content: "Answer withheld" }],
      evidence: { read: ["A#1"] },
      plan: {
        goal: "Review", goalVersion: 1, revision: 1,
        stages: [{ id: "A", document: "A", description: "Review A", criteria: ["time"],
          dependsOn: [], status: "pending", evidence: [] }],
      },
    });
    const runtime = pilotAgent(async () => { throw Error("Unexpected generation"); });
    const scope = () => transaction(pool, (db) => capabilities(db, lease, state, runtime));
    const repair = await scope();
    expect(repair.tools.map((tool) => tool.name)).toEqual(["update_plan"]);
    expect(repair.instructions).toContain('"evidence":["read"]');
    state.history.push({ role: "user", content: "Check something else." });
    expect((await scope()).tools.map((tool) => tool.name)).toContain("read_document");
  });
  it("dispatches a ready reviewer before parent reads without blocking prerequisites", async ({ onTestFinished }) => {
    const sessionId = crypto.randomUUID();
    await createSession(pool, sessionId, owner);
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    await admit(pool, owner, { sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text: "Delegate first" });
    const lease = await claim(pool);
    if (!lease || lease.session_id !== sessionId) throw Error("No comparison");
    const state = runSchema.parse({});
    const stages = ["A", "B"].map((id) => ({
      id, document: id, assignee: id === "B" ? "reviewer" : "parent",
      description: "Read " + id, criteria: ["source"], dependsOn: [],
    }));
    expect(applyPlan(state, { action: "create", goal: "compare", stages })).toHaveProperty("accepted");
    const scope = () => transaction(pool, (db) => liveReviewers.prepare(db, lease, state));
    const ready = await scope();
    expect(ready.tools.map((tool) => tool.name)).toContain("run_agent");
    expect(ready.tools.map((tool) => tool.name)).not.toContain("read_document");
    const read = { name: "read_document", id: "read", arguments: JSON.stringify({ document: "A" }) };
    expect(ready.explainUnavailable?.(read)).toContain("run_agent");
    const refusal = await transaction(pool, (db) => liveReviewers.intercept(db, lease, state, {
      operationId: crypto.randomUUID(), status: "pending", call: read,
    }));
    expect(refusal?.evidenceRefs).toEqual([]);
    expect(applyPlan(state, {
      action: "revise", revision: 1, goal: "compare",
      stages: stages.map((stage) => stage.id === "B" ? { ...stage, dependsOn: ["A"] } : stage),
    })).toHaveProperty("accepted");
    expect((await scope()).tools.map((tool) => tool.name)).toContain("read_document");
  });
  it("offers only ready review stages until their prerequisites are complete", async () => {
    const { sessionId, lease, state } = await start();
    const first = state.plan?.stages[0];
    if (!first || !state.plan) throw Error("missing review stage");
    state.plan.stages.push({ ...first, id: "dependent", document: "A", dependsOn: [first.id] });
    const scope = () => transaction(pool, (db) => children.prepare(db, lease, state));
    const offered = async () => (await scope()).tools.find((entry) => entry.name === "run_agent")?.parameters;
    const read = (document: string) =>
      transaction(pool, (db) =>
        children.intercept(db, lease, state, {
          operationId: crypto.randomUUID(),
          status: "pending",
          call: { id: "parent-read", name: "read_document", arguments: JSON.stringify({ document }) },
        }),
      );
    expect((await read("B"))?.text).toContain("Invalid or unavailable assignment");
    expect((await read("A"))?.text).toContain("Invalid or unavailable assignment");
    expect(await offered()).toBeUndefined();
    state.delegations = [];
    expect(await offered()).toMatchObject({ properties: { stageId: { enum: ["review"] } } });
    expect((await scope()).tools.find((entry) => entry.name === "read_document")?.parameters).toMatchObject({
      properties: { document: { enum: ["B"] } },
    });
    const options = await scope();
    expect(options.tools.filter((entry) => entry.name !== "send_message")[0]).toMatchObject({
      name: "run_agent", parameters: { properties: { document: { enum: ["B"] } } },
    });
    expect(options.instructions).toContain('{"stageId":"review","document":"B","task":"Review B"}');
    const blocked = await read("A");
    expect(JSON.parse(blocked?.text ?? "{}").readyActions).toContainEqual({
      name: "run_agent", arguments: { stageId: "review", document: "B", task: "Review B" },
    });
    first.status = "completed";
    expect(await offered()).toMatchObject({ properties: { stageId: { enum: ["dependent"] } } });
    const dependent = state.plan.stages[1];
    if (!dependent) throw Error("missing dependent stage");
    dependent.status = "completed";
    dependent.citations = ["A#1"];
    const completed = await scope();
    expect(completed.instructions).toContain("All stages are complete");
    expect(completed.instructions).toContain("exact source labels: A §1");
    expect(completed.instructions).not.toContain("C §1");
    expect(completed.explainUnavailable?.({ id: "again", name: "send_message", arguments: "{}" }))
      .toContain("Do not send another review request");
    state.goalVersion++;
    expect((await scope()).tools.map((entry) => entry.name)).not.toContain("read_document");
    await closeSession(pool, owner, sessionId);
  });
  it("defaults a repeat review to the original reviewer but allows an independent new one", async ({ onTestFinished }) => {
    const { sessionId, lease, childId } = await start();
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    const child = await claim(pool);
    if (!child) throw Error("no reviewer");
    await transition(pool, child, async (db, current) => {
      current.cursor_seq = current.input_seq;
      return children.finish(db, current, runSchema.parse({ evidence: { proof: ["B#1"] } }), {
        kind: "finish",
        text: "Birch citation",
      });
    });
    await transition(pool, lease, async (db, current) => {
      current.cursor_seq = current.input_seq;
      return { kind: "finish", text: "Reviewed" };
    });
    await admit(pool, owner, { sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text: "check" });
    const next = await claim(pool);
    if (!next) throw Error("no follow-up");
    const state = runSchema.parse({});
    state.history.push(
      { role: "user", content: "Verify B with the reviewer." },
      { role: "assistant", content: "", toolCalls: [
        { id: "blocked", name: "read_document", arguments: JSON.stringify({ document: "B" }) },
      ] },
      { role: "tool", toolCallId: "blocked", content: JSON.stringify({ error: "Read denied" }) },
    );
    const correction = await transaction(pool, (db) => children.prepare(db, next, state));
    expect(correction.instructions).toContain("use update_plan now");
    expect(correction.tools).toEqual([]);
    const stage = { id: "check", document: "B", description: "Check B", criteria: ["citation"], dependsOn: [] };
    expect(applyPlan(state, { action: "create", goal: "check", stages: [stage] })).toHaveProperty("accepted");
    const attempt = () => transaction(pool, async (db) => {
      const scope = await children.prepare(db, next, state);
      const receipt = await children.intercept(db, next, state, {
        operationId: crypto.randomUUID(),
        status: "pending",
        call: {
          id: crypto.randomUUID(),
          name: "run_agent",
          arguments: JSON.stringify({ stageId: "check", task: "Read B", document: "B" }),
        },
      });
      return { names: scope.tools.map((entry) => entry.name), result: receipt?.text };
    });
    const followUp = await attempt();
    expect(followUp.names).toContain("send_message");
    expect(followUp.names).not.toContain("run_agent");
    expect(followUp.names).not.toContain("read_document");
    const read = () => transaction(pool, (db) => children.intercept(db, next, state, {
      operationId: crypto.randomUUID(), status: "pending",
      call: { id: "direct", name: "read_document", arguments: JSON.stringify({ document: "B" }) },
    }));
    expect((await read())?.text).toContain("send_message");
    expect(followUp.result).toContain("send_message");
    expect(state.delegations).toEqual([]);
    const direct = runSchema.parse({});
    expect(applyPlan(direct, {
      action: "create", goal: "Read directly", stages: [{ ...stage, assignee: "parent" }],
    })).toHaveProperty("accepted");
    const directScope = await transaction(pool, (db) => children.prepare(db, next, direct));
    expect(directScope.tools.map((entry) => entry.name)).toEqual(["read_document", "close_agent"]);
    expect(applyPlan(state, {
      action: "revise", revision: 1, goal: "check", stages: [{ ...stage, freshReviewer: true }],
    })).toHaveProperty("accepted");
    const restricted = await transaction(pool, (db) => children.prepare(db, next, state));
    expect(restricted.tools.map((entry) => entry.name)).not.toContain("read_document");
    expect(restricted.tools.map((entry) => entry.name)).not.toContain("send_message");
    for (const call of [
      { name: "send_message", arguments: JSON.stringify({ stageId: "check", childId, message: "Read B" }) },
      { name: "read_document", arguments: JSON.stringify({ document: "B" }) },
    ]) {
      const rejection = await transaction(pool, (db) =>
        children.intercept(db, next, state, {
          operationId: crypto.randomUUID(), status: "pending", call: { ...call, id: crypto.randomUUID() },
        }),
      );
      expect(rejection?.text).toContain("error");
    }
    const fresh = await attempt();
    expect(fresh.names).toContain("run_agent");
    const accepted = z.object({ accepted: z.literal(true), childId: z.uuid() }).parse(JSON.parse(fresh.result ?? "{}"));
    expect(accepted.childId).not.toBe(childId);
  });
  it("can request a second independent comparison in the same session", async ({ onTestFinished }) => {
    const sessionId = crypto.randomUUID();
    await createSession(pool, sessionId, owner);
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    const runtime: Runtime = {
      ...documents,
      extension: children,
      async decide(request) {
        const decision = recordedReview(request);
        if (!decision) throw Error("Unexpected request");
        return decision;
      },
    };
    for (let i = 0; i < 2; i++)
      await admit(pool, owner, { sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text: comparePrompt });
    for (let i = 0; i < 75; i++) if (!(await runStep(pool, runtime))) break;
    const reviews = await pool.query(
      "select count(distinct child_id)::int as reviewers from agent_requests where root_id=$1 and outcome='completed'",
      [sessionId],
    );
    expect(reviews.rows).toEqual([{ reviewers: 2 }]);
    const outcome = await replay(pool, owner, sessionId, 0);
    expect(outcome?.events.filter((event) => event.kind === "completed")).toHaveLength(2);
  });
  it("addresses the latest cited review across independent comparisons and a summary", async ({ onTestFinished }) => {
    const sessionId = crypto.randomUUID();
    await createSession(pool, sessionId, owner);
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    const enqueue = (text: string) =>
      admit(pool, owner, { sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text });
    let wrongHandleAttempted = false;
    let advertised: unknown;
    const runtime: Runtime = {
      ...documents,
      extension: children,
      async decide(request) {
        const decision = recordedReview(request);
        if (!decision) throw Error("Unexpected request");
        if (!wrongHandleAttempted && decision.message.toolCalls[0]?.name === "send_message") {
          const first = await pool.query(
            `select r.child_id from agent_requests r join agent_turns t on r.parent_turn=t.id
             where r.root_id=$1 and r.assignment='C' and r.outcome='completed' order by t.position limit 1`,
            [sessionId],
          );
          const previousReviewer = z.uuid().parse(first.rows[0]?.child_id);
          wrongHandleAttempted = true;
          advertised = request.tools.find((tool) => tool.name === "send_message")?.parameters;
          return {
            message: {
              role: "assistant", content: "", toolCalls: [{
                id: "wrong", name: "send_message",
                arguments: JSON.stringify({ childId: previousReviewer, stageId: "C", message: "Check again" }),
              }],
            },
          };
        }
        return decision;
      },
    };
    async function drain() {
      for (let i = 0; i < 80; i++) if (!(await runStep(pool, runtime))) return;
      throw Error("Did not drain");
    }
    for (let i = 0; i < 2; i++) {
      const admitted = await enqueue(comparePrompt);
      if ("error" in admitted) throw Error("No comparison");
      for (let n = 0; n < 30; n++) {
        await runStep(pool, runtime);
        if ((await pool.query("select from agent_requests where parent_turn=$1", [admitted.turnId])).rowCount) break;
      }
      await admit(pool, owner, { sessionId, lane: "next-step", requestId: crypto.randomUUID(),
        targetTurnId: admitted.turnId, text: replacePrompt, changeGoal: true });
      await drain();
    }
    await enqueue(summaryPrompt);
    await enqueue(verifyPrompt);
    await drain();
    const result = await pool.query(
      `select r.child_id from agent_requests r join agent_turns t on r.parent_turn=t.id
       where r.root_id=$1 and r.assignment='C' and r.outcome='completed' order by t.position`,
      [sessionId],
    );
    expect(wrongHandleAttempted).toBe(true);
    expect(advertised).toMatchObject({ properties: { childId: { enum: [result.rows[1]?.child_id] } } });
    expect(result.rows).toHaveLength(3);
    expect(result.rows[1]).not.toEqual(result.rows[0]);
    expect(result.rows[2]).toEqual(result.rows[1]);
  });
  it("cancels old child work at goal admission, fences its lease and rejects cross-session closure", async () => {
    const { sessionId, lease } = await start();
    const child = await claim(pool);
    if (!child) throw Error("no child");
    expect(await closeSession(pool, "b".repeat(64), sessionId)).toBe(false);
    await admit(pool, owner, {
      sessionId,
      lane: "next-step",
      targetTurnId: lease.id,
      requestId: crypto.randomUUID(),
      text: "Use C instead",
      changeGoal: true,
    });
    expect(await transition(pool, child, () => ({ kind: "finish", text: "late" }))).toBe(false);
    expect(
      (await pool.query("select outcome from agent_requests where parent_turn=$1", [lease.id])).rows,
    ).toEqual([{ outcome: "cancelled" }]);
    expect(await closeSession(pool, owner, sessionId)).toBe(true);
    expect(await replay(pool, owner, sessionId, 0)).toMatchObject({
      closed: true,
      events: [
        expect.objectContaining({ kind: "input" }),
        expect.objectContaining({ kind: "progress" }),
        expect.objectContaining({ kind: "input" }),
        expect.objectContaining({ kind: "failed" }),
      ],
    });
    expect(await closeSession(pool, owner, sessionId)).toBe(true);
    expect(
      (await pool.query("select from agent_sessions where root_id=$1 and not closed", [sessionId])).rowCount,
    ).toBe(0);
  });
  it.each(["before", "after"])("pairs the wait once if delivery comes %s parking", async (when) => {
    const { sessionId, lease, state, requestId, childId } = await start();
    const child = await claim(pool);
    if (!child) throw Error("no reviewer");
    const complete = () =>
      transition(pool, child, async (db, current) => {
        current.cursor_seq = current.input_seq;
        const scoped = await children.prepare(db, current, runSchema.parse({}));
        expect(scoped.tools.map((tool) => tool.name)).toEqual(["read_document"]);
        expect(scoped.instructions).toContain("independent reviewer of B only");
        expect(scoped.instructions).not.toContain("update_plan");
        const scopedState = runSchema.parse({ evidence: { citation: ["B#1"] } });
        const read = async (document: string) =>
          children.intercept(db, current, scopedState, {
            operationId: crypto.randomUUID(),
            status: "pending",
            call: { id: "read", name: "read_document", arguments: JSON.stringify({ document }) },
          });
        expect((await read("A"))?.evidenceRefs).toEqual([]);
        expect((await read("B"))?.evidenceRefs).toEqual(["B#1"]);
        return children.finish(db, current, scopedState, { kind: "finish", text: "Birch citation" });
      });
    if (when === "before") expect(await complete()).toBe(true);
    await transition(pool, lease, async (db, current) => {
      current.cursor_seq = 1;
      const scope = await children.prepare(db, current, state);
      expect(scope.tools.map((entry) => entry.name)).toContain("wait_agent");
      const status = await children.intercept(db, current, state, {
        operationId: crypto.randomUUID(),
        status: "pending",
        call: { id: "wait", name: "wait_agent", arguments: JSON.stringify({ requestId }) },
      });
      expect(status?.text).toBe(
        JSON.stringify({ requestId, status: when === "before" ? "completed" : "waiting" }),
      );
      return status?.parkFor ? { kind: "park", requestId } : { kind: "yield" };
    });
    if (when === "after") {
      expect(await claim(pool)).toBeUndefined();
      expect(await complete()).toBe(true);
    }
    expect(await complete()).toBe(false);
    const parent = await claim(pool);
    expect(parent?.id).toBe(lease.id);
    expect(parent?.input_seq).toBe(2);
    expect(
      (
        await pool.query("select payload->>'kind' as kind from agent_inbox where turn_id=$1 order by seq", [
          lease.id,
        ])
      ).rows,
    ).toEqual([{ kind: "user" }, { kind: "child.result" }]);
    expect(await closeSession(pool, owner, childId)).toBe(false);
    await closeSession(pool, owner, sessionId);
  });
  it("offers a wait on open work and reopens messaging after steering or for a distinct stage", async ({ onTestFinished }) => {
    const { sessionId, lease, state, childId, requestId } = await start();
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    state.history.push(
      { role: "user", content: "Review an independent record" },
      { role: "assistant", content: "", toolCalls: [{ name: "run_agent", id: "delegate", arguments: "{}" }] },
      { role: "tool", toolCallId: "delegate", content: JSON.stringify({ accepted: true, childId, requestId }) },
    );
    const scope = () => transaction(pool, (db) => children.prepare(db, lease, state));
    const pending = await scope();
    expect(pending.tools.map((tool) => tool.name)).not.toContain("send_message");
    expect(pending.instructions).toContain('wait_agent with {"requestId":"' + requestId + '"}');
    const first = state.plan?.stages[0];
    if (!first || !state.plan) throw Error("No stage");
    state.plan.stages.push({ ...first, id: "further" });
    expect((await scope()).tools.find((tool) => tool.name === "send_message")?.parameters)
      .toMatchObject({ properties: { stageId: { enum: ["further"] } } });
    const send = () => transaction(pool, (db) => children.intercept(db, lease, state, {
      operationId: crypto.randomUUID(), status: "pending",
      call: {
        id: "message", name: "send_message",
        arguments: JSON.stringify({ stageId: "review", childId, message: "Further work" }),
      },
    }));
    expect((await send())?.text).toContain("error");
    state.history.push({ role: "user", content: "Send additional requirements" });
    expect((await scope()).tools.find((tool) => tool.name === "send_message")?.parameters)
      .toMatchObject({ properties: { stageId: { enum: ["review", "further"] } } });
    expect((await send())?.text).toContain("accepted");
  });
  it("serializes busy sends, refuses cross-session handles, and closes each pending request once", async () => {
    const { sessionId, lease, state, childId } = await start();
    const running = await claim(pool);
    if (!running) throw Error("no reviewer");
    const invoke = (name: string, args: unknown) =>
      transaction(pool, (db) =>
        children.intercept(db, lease, state, {
          operationId: crypto.randomUUID(),
          status: "pending",
          call: { id: crypto.randomUUID(), name, arguments: JSON.stringify(args) },
        }),
      );
    expect(
      (await invoke("send_message", { childId: crypto.randomUUID(), message: "forged" }))?.text,
    ).toContain("error");
    expect((await invoke("send_message", { childId, message: "bad\u0000assignment" }))?.text).toContain(
      "error",
    );
    expect((await invoke("send_message", { childId, message: "check again" }))?.text).toContain("accepted");
    expect(
      (await pool.query("select status from agent_turns where session_id=$1 order by position", [childId]))
        .rows,
    ).toEqual([{ status: "running" }, { status: "queued" }]);
    expect(await claim(pool)).toBeUndefined();
    for (let i = 0; i < 2; i++) expect((await invoke("close_agent", { childId }))?.text).toContain("closed");
    expect((await invoke("send_message", { childId, message: "late" }))?.text).toContain("error");
    expect(
      (await pool.query("select outcome from agent_requests where child_id=$1", [childId])).rows,
    ).toEqual([{ outcome: "cancelled" }, { outcome: "cancelled" }]);
    expect(
      (
        await pool.query("select from agent_inbox where turn_id=$1 and payload->>'kind'='child.result'", [
          lease.id,
        ])
      ).rowCount,
    ).toBe(2);
    expect(await transition(pool, running, () => ({ kind: "finish", text: "late" }))).toBe(false);
    await closeSession(pool, owner, sessionId);
  });
  it("reserves shared work before admission and rolls back the complete assignment on denial", async () => {
    const { sessionId, lease, state } = await start();
    await pool.query("update agent_turns set budget=jsonb_set(budget,'{remainingSpend}','0') where id=$1", [
      lease.id,
    ]);
    const denied = await transaction(pool, (db) =>
      children.intercept(db, lease, state, {
        operationId: crypto.randomUUID(),
        status: "pending",
        call: {
          id: "over",
          name: "run_agent",
          arguments: JSON.stringify({ stageId: "review", task: "read another", document: "B" }),
        },
      }),
    );
    expect(denied?.text).toContain("error");
    expect((await pool.query("select from agent_sessions where root_id=$1", [sessionId])).rowCount).toBe(2);
    expect((await pool.query("select from agent_requests where root_id=$1", [sessionId])).rowCount).toBe(1);
    await closeSession(pool, owner, sessionId);
  });
  it("rejects wrong-document work, unsafe identifiers and call reuse while the original receipt is outstanding", async () => {
    const { sessionId, lease, state, childId } = await start();
    const attempt = (id: string, name: string, args: unknown) =>
      transaction(pool, (db) =>
        children.intercept(db, lease, state, {
          operationId: crypto.randomUUID(),
          status: "pending",
          call: { id, name, arguments: JSON.stringify(args) },
        }),
      );
    const scoped = { task: "review B", document: "B", stageId: "review" };
    expect((await attempt("mismatch", "run_agent", { ...scoped, document: "C" }))?.text).toContain("error");
    expect((await attempt("delegate", "read_document", { document: "C" }))?.text).toContain("error");
    expect((await attempt("second", "run_agent", scoped))?.text).toContain("error");
    expect((await attempt("delegate", "run_agent", scoped))?.text).toContain("error");
    for (const id of ["__proto__", "prototype", "constructor", "toString"]) {
      expect((await attempt(id, "run_agent", scoped))?.text).toContain("error");
    }
    const replacement = {
      id: "review",
      document: "C",
      description: "Review C",
      criteria: ["citation"],
      dependsOn: [],
    };
    expect(
      applyPlan(state, { action: "revise", revision: 1, goal: "compare", stages: [replacement] }),
    ).toHaveProperty("accepted");
    expect(
      (await attempt("other", "send_message", { childId, stageId: "review", message: "Check C" }))?.text,
    ).toContain("error");
    expect((await pool.query("select from agent_requests where root_id=$1", [sessionId])).rowCount).toBe(1);
    await closeSession(pool, owner, sessionId);
  });
  it("adds missing citations only for evidence used by the finished plan", async () => {
    const { sessionId, lease, state } = await start();
    const child = await claim(pool);
    if (!child) throw Error("no reviewer");
    await transition(pool, child, async (db, current) => {
      current.cursor_seq = current.input_seq;
      return children.finish(db, current, runSchema.parse({ evidence: { proof: ["B#1"] } }), {
        kind: "finish",
        text: "B evidence",
      });
    });
    state.evidence = { delegate: ["B#1"], unrelated: ["C#1"] };
    expect(applyPlan(state, {
      action: "complete", revision: 1, stageId: "review", evidence: ["delegate"],
    })).toHaveProperty("accepted", true);
    const finish = (text: string) =>
      transaction(pool, (db) => recordedChildren.finish(db, lease, state, { kind: "finish", text }));
    expect(await finish("Reviewed")).toEqual({ kind: "finish", text: "Reviewed (B §1)" });
    expect(await finish("Reviewed B §1")).toEqual({ kind: "finish", text: "Reviewed B §1" });
    const steering = await admit(pool, owner, {
      sessionId,
      requestId: crypto.randomUUID(),
      lane: "next-step",
      targetTurnId: lease.id,
      text: replacePrompt,
      changeGoal: true,
    });
    if ("error" in steering) throw Error("steering rejected");
    await transaction(pool, (db) =>
      drainInputs(
        db,
        { ...lease, goal_version: 2, cursor_seq: steering.seq - 1, input_seq: steering.seq },
        state,
        { ...documents, extension: children, decide: async () => { throw Error("Unexpected model call"); } },
      ),
    );
    expect(state.plan?.stages[0]?.citations).toEqual([]);
    expect(await finish("Revised")).toEqual({ kind: "finish", text: "Revised" });
    await closeSession(pool, owner, sessionId);
  });
  it("removes superseded record exchanges as units while keeping completed citations after steering", async () => {
    const { sessionId, lease, state } = await start();
    state.history = [
      { role: "user", content: "Compare these records" },
      { role: "assistant", content: "", toolCalls: [
        { name: "read_document", id: "one", arguments: '{"document":"A"}' },
        { name: "read_document", id: "two", arguments: '{"document":"B"}' },
      ] },
      { role: "tool", toolCallId: "one", content: "Atlas" },
      { role: "tool", toolCallId: "two", content: "Birch" },
      { role: "runtime", content: '{"kind":"child.result","summary":"Birch"}' },
    ];
    const review = state.plan?.stages[0];
    if (!review) throw Error("No stage");
    state.plan?.stages.push({ ...review, id: "first", document: "A", status: "completed", evidence: ["one"] });
    state.evidence = { one: ["A#1"], two: ["B#1"] };
    const steering = await admit(pool, owner, {
      sessionId, requestId: crypto.randomUUID(), lane: "next-step", targetTurnId: lease.id,
      text: "Replace the second record", changeGoal: true,
    });
    if ("error" in steering) throw Error("steering rejected");
    await transaction(pool, (db) =>
      drainInputs(db, { ...lease, goal_version: 2, cursor_seq: steering.seq - 1, input_seq: steering.seq },
        state, { ...documents, extension: children, decide: async () => { throw Error("No decision"); } }),
    );
    expect(state.history.map((entry) => entry.role)).toEqual(["user", "assistant", "tool", "tool", "runtime", "user"]);
    expect(context(state, { tools: [], instructions: "", history: children.history })?.messages.map((entry) => entry.role))
      .toEqual(["system", "user", "user"]);
    expect(state.evidence).toEqual({});
    const scope = await transaction(pool, (db) => children.prepare(db, { ...lease, goal_version: 2 }, state));
    expect(scope.instructions).toContain("Pilot Atlas");
    expect(scope.instructions).not.toContain("Pilot Birch");
    await closeSession(pool, owner, sessionId);
  });
  it.each([undefined, "reviewer"] as const)("handles a failed review with assignee %s", async (assignee) => {
    const { sessionId, lease, state, requestId } = await start();
    const stage = state.plan?.stages[0];
    const child = await claim(pool);
    if (!stage || !child) throw Error("No assigned stage");
    stage.assignee = assignee;
    await transition(pool, child, async (db, current) => {
      current.cursor_seq = current.input_seq;
      return children.finish(db, current, runSchema.parse({}), { kind: "fail", text: "No findings" });
    });
    const scope = await transaction(pool, async (db) => {
      await children.consume(db, lease, state, { kind: "child.result", requestId, goalVersion: 1 });
      return children.prepare(db, lease, state);
    });
    await closeSession(pool, owner, sessionId);
    expect(scope.tools.some((tool) => tool.name === "read_document")).toBe(assignee === undefined);
    state.evidence.direct = ["B#1"];
    const result = applyPlan(state, { action: "complete", revision: 1, stageId: "review", evidence: ["direct"] });
    if (assignee === "reviewer") expect(result).toHaveProperty("error", "missing evidence for B");
    else expect(result).toHaveProperty("accepted", true);
  });
  it("binds evidence to the assignment when the same goal and stage ID are reused", async () => {
    const { sessionId, lease, state, requestId } = await start();
    const child = await claim(pool);
    if (!child) throw Error("no reviewer");
    await transition(pool, child, async (db, current) => {
      current.cursor_seq = current.input_seq;
      return children.finish(db, current, runSchema.parse({ evidence: { proof: ["B#1"] } }), {
        kind: "finish",
        text: "B evidence",
      });
    });
    const delivery = { kind: "child.result", requestId, goalVersion: 1 };
    const consume = () => transaction(pool, (db) => children.consume(db, lease, state, delivery));
    expect((await consume())?.role).toBe("runtime");
    expect(state.evidence.delegate).toEqual(["B#1"]);
    state.evidence.delegate = ["A#1"];
    expect(await consume()).toBeUndefined();
    expect(state.evidence.delegate).toEqual(["A#1"]);
    const replacement = {
      id: "review",
      document: "C",
      description: "Review C",
      criteria: ["citation"],
      dependsOn: [],
    };
    expect(
      applyPlan(state, { action: "revise", revision: 1, goal: "compare", stages: [replacement] }),
    ).toHaveProperty("accepted");
    expect(state.evidence).toEqual({});
    expect(await consume()).toBeUndefined();
    expect(
      applyPlan(state, { action: "complete", revision: 2, stageId: "review", evidence: ["delegate"] }),
    ).toHaveProperty("error");
    await closeSession(pool, owner, sessionId);
  });
  it("revises a delegated comparison in flight, recovers a delivered result and restores the expired reviewer", async () => {
    const sessionId = crypto.randomUUID();
    await createSession(pool, sessionId, owner);
    const first = await admit(pool, owner, {
      sessionId,
      lane: "next-turn",
      requestId: crypto.randomUUID(),
      text: comparePrompt,
    });
    if ("error" in first) throw Error("admission rejected");
    let steered = false;
    const requests: string[] = [];
    const parentRequests: ModelRequest[] = [];
    const runtime: Runtime = {
      ...documents,
      extension: children,
      async decide(request) {
        const system = request.messages[0]?.content ?? "";
        requests.push(system);
        if (!system.includes("independent reviewer of")) parentRequests.push(request);
        if (!steered && system.includes("independent reviewer of B")) {
          steered = true;
          await admit(pool, owner, {
            sessionId,
            lane: "next-step",
            targetTurnId: first.turnId,
            requestId: crypto.randomUUID(),
            text: replacePrompt,
            changeGoal: true,
          });
          await admit(pool, owner, {
            sessionId,
            lane: "next-turn",
            requestId: crypto.randomUUID(),
            text: summaryPrompt,
          });
        }
        const decision = recordedReview(request);
        if (!decision) throw Error("fixture does not recognize this request");
        return decision;
      },
    };
    for (let i = 0; i < 75; i++) {
      if (!(await runStep(pool, runtime))) break;
      if (
        (await pool.query("select from agent_requests where root_id=$1 and outcome='completed'", [sessionId]))
          .rowCount
      )
        break;
    }
    expect(steered).toBe(true);
    expect(
      (
        await pool.query(
          "select assignment,outcome from agent_requests where root_id=$1 order by assignment",
          [sessionId],
        )
      ).rows,
    ).toEqual([
      { assignment: "B", outcome: "cancelled" },
      { assignment: "C", outcome: "completed" },
    ]);
    const restarted = new Pool({ connectionString, options: "-c search_path=" + schema });
    async function drain() {
      for (let i = 0; i < 50; i++) if (!(await runStep(restarted, runtime))) return;
      throw Error("did not drain");
    }
    try {
      await drain();
      const answers = await restarted.query(
        "select text from agent_events where session_id=$1 and kind='completed' order by seq",
        [sessionId],
      );
      const retained = await restarted.query(
        "select state->'plan'->'stages'->0->'citations' as citations, state->'evidence' ? 'source-A' as eligible from agent_turns where id=$1",
        [first.turnId],
      );
      expect(retained.rows).toEqual([{ citations: ["A#1"], eligible: false }]);
      const summary = parentRequests.find((entry) => entry.messages.at(-1)?.content === summaryPrompt);
      const comparison = parentRequests.at(-2);
      for (const request of [comparison, summary]) {
        const facts = request?.messages[0]?.content;
        expect(facts).toContain("A §1. Pilot Atlas delivered in 12 days, cost $420 and required two reviewers.");
        expect(facts).toContain("C §1. Pilot Cedar delivered in 9 days, cost $510 and required one reviewer.");
        expect(facts).not.toContain("Pilot Birch");
      }
      expect(summary?.messages[0]?.content).toContain('"eligibleEvidence":{}');
      expect(summary?.messages[0]?.content).toContain("one paragraph");
      expect(summary?.messages[0]?.content).toContain("reviewer count and section citation for every record");
      expect(summary?.messages.slice(1).map((entry) => entry.role)).toEqual([
        "user", "user", "runtime", "assistant", "user",
      ]);
      expect(JSON.parse(summary?.messages[3]?.content ?? "{}")).toEqual({
        kind: "review.source", document: "C", requestId: expect.any(String), childId: expect.any(String), callId: "assign-C",
      });
      expect(answers.rows).toHaveLength(2);
      expect(answers.rows[0]?.text).toContain("A §1");
      expect(answers.rows[0]?.text).toContain("C §1");
      expect(answers.rows[1]?.text).toEqual(answers.rows[0]?.text);
      await restarted.query("update agent_children set expires_at=clock_timestamp() where root_id=$1", [
        sessionId,
      ]);
      await children.sweep?.(restarted);
      expect(
        (
          await restarted.query("select from agent_children where root_id=$1 and expired_at is not null", [
            sessionId,
          ])
        ).rowCount,
      ).toBe(2);
      await admit(restarted, owner, {
        sessionId,
        lane: "next-turn",
        requestId: crypto.randomUUID(),
        text: verifyPrompt,
      });
      await drain();
      const verification = await restarted.query(
        "select text from agent_events where session_id=$1 and kind='completed' order by seq desc limit 1",
        [sessionId],
      );
      expect(verification.rows[0]?.text).toBe(
        "Verified: C §1. Pilot Cedar delivered in 9 days, cost $510 and required one reviewer.",
      );
      const returning = parentRequests.find((entry) => entry.messages.at(-1)?.role === "tool" &&
        entry.messages.some((message) => message.role === "tool" && message.toolCallId === "follow-plan"));
      expect(returning?.tools.map((tool) => tool.name)).toContain("send_message");
      expect(returning?.tools.map((tool) => tool.name)).not.toContain("run_agent");
      expect(returning?.tools.map((tool) => tool.name)).not.toContain("read_document");
      expect(
        requests.some((prompt) => prompt.includes("independent reviewer of C") && prompt.includes("C §1")),
      ).toBe(true);
      expect(
        (
          await restarted.query(
            "select count(distinct child_id)::int as sessions,count(distinct parent_turn)::int as turns from agent_requests where root_id=$1 and outcome='completed'",
            [sessionId],
          )
        ).rows,
      ).toEqual([{ sessions: 1, turns: 2 }]);
      const inbox = await restarted.query(
        "select turn_id from agent_inbox where session_id=$1 and payload->>'kind'='child.result'",
        [sessionId],
      );
      expect(inbox.rows).toHaveLength(2);
      expect(new Set(inbox.rows.map((row) => row.turn_id)).size).toBe(2);
    } finally {
      await closeSession(pool, owner, sessionId);
      await restarted.end();
    }
  });
});
