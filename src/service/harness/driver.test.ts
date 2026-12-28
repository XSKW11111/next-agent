import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { z } from "zod";
import { pilotAgent } from "../agents/pilot/agent";
import { generalAgent } from "../agents/general";
import { reserveChild } from "./budget";
import { transaction, admit, createSession, events, claim } from "./store";
import { runStep } from "./driver";
import { drainInputs } from "./context";
import { runSchema } from "./state";
import { runSchema as pilotRunSchema } from "../agents/pilot/state";
import { applyPlan } from "../agents/pilot/plan";
import type { Runtime } from "./extension";
import type { ModelToolCall, ModelRequest } from "./contracts";
import { duplicatePlan, interruptedSearch } from "../eval/harness-baseline";
import { withApprovals } from "../agents/pilot/approvals";
import { children } from "../agents/pilot/children";
import { closeSession, retire } from "./child-directory";
import { documents } from "../agents/pilot/documents";
import { comparePrompt, recordedChildren, recordedReview, summaryPrompt } from "../agents/pilot/recorded-review";

const schema = "steps_" + crypto.randomUUID().replaceAll("-", "");
const connectionString = process.env.AGENT_TEST_DATABASE_URL;
const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
const owner = "c".repeat(64);
const reply = (content: string, toolCalls: ModelToolCall[] = []) =>
  ({ message: { role: "assistant", content, toolCalls } }) as const;
const runtime: Runtime = {
  instructions: "Use the supplied facts.",
  tools: [{ name: "search_products", description: "Read", parameters: { type: "object" } }],
  read: async ({ call }) => ({ text: call.id, evidenceRefs: ["A"] }),
  decide: async () => reply("Done"),
};

async function start(text: string) {
  const sessionId = crypto.randomUUID();
  await createSession(pool, sessionId, owner);
  const receipt = await admit(pool, owner, {
    sessionId,
    lane: "next-turn",
    requestId: crypto.randomUUID(),
    text,
  });
  if ("error" in receipt) throw Error(receipt.error);
  return { sessionId, turnId: receipt.turnId };
}

async function drain(agent: Runtime) {
  for (let i = 0; i < 50; i++) if (!(await runStep(pool, agent))) return;
  throw Error("worker did not become idle");
}

describe.skipIf(!connectionString)("step recovery", () => {
  beforeAll(async () => {
    await pool.query("create schema " + schema);
    await pool.query(await readFile("supabase/migrations/20261227000000_agent.sql", "utf8"));
    await pool.query(await readFile("supabase/migrations/20261227000050_agent_budget.sql", "utf8"));
    await pool.query(await readFile("supabase/migrations/20261227000100_agent_children.sql", "utf8"));
    await pool.query(await readFile("supabase/migrations/20261227000200_agent_approvals.sql", "utf8"));
  });
  afterAll(async () => {
    await pool.query("drop schema " + schema + " cascade");
    await pool.end();
  });
  it("keeps open-ended chat and its follow-up outside business response templates", async () => {
    const { sessionId } = await start("Write a poem about SQL and a discount code in Markdown.");
    const poem = "**SQL at dawn**\n\nEARLY-FICTION drifts away.";
    const requests: ModelRequest[] = [];
    const chat = generalAgent(async (request) => {
      requests.push(request);
      return reply(requests.length === 1 ? poem : '{"title":"SQL at dawn"}');
    });
    await drain(chat);
    await admit(pool, owner, {
      sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text: "Return the title as JSON.",
    });
    await drain(chat);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.tools.map((tool) => tool.name)).toEqual(["run_agent", "send_message", "wait_agent", "close_agent", "update_plan"]);
    expect(requests[0]?.messages[0]?.content).not.toMatch(/synthetic pilot|Early Risers|shop|delivery time|handoff|document review/i);
    expect(requests[0]?.messages[0]?.content).toContain("You do not represent a business or service");
    expect(requests[1]?.messages).toContainEqual({ role: "assistant", content: poem, toolCalls: [] });
    const published = await events(pool, owner, sessionId, 0);
    expect(published?.filter((event) => event.kind === "completed").map((event) => event.text))
      .toEqual([poem, '{"title":"SQL at dawn"}']);
  });

  it("keeps the live model's own response after a delegated comparison", async ({ onTestFinished }) => {
    const { sessionId } = await start(comparePrompt);
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    await drain(pilotAgent(async (request) => {
      const decision = recordedReview(request);
      if (!decision) throw Error("Unexpected comparison");
      return decision;
    }));
    await admit(pool, owner, {
      sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text: "Please recap the comparison.",
    });
    const answer = "Atlas arrived five days sooner (A §1, B §1).";
    await drain(pilotAgent(async () => reply(answer)));
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.text).toBe(answer);
  });

  it("requires a scoped plan before a multi-record batch while allowing individual direct reads", async () => {
    await start("Review these pilot records");
    const reads: string[] = [];
    const requests: ModelRequest[] = [];
    const read = (id: string, document: string) => ({ id, name: "read_document", arguments: JSON.stringify({ document }) });
    const decisions = [
      reply("", [read("first", "B"), read("second", "C")]),
      reply("", [read("single", "B")]),
      reply("Finished a single record"),
    ];
    await drain({
      ...documents,
      extension: children,
      read(input) {
        reads.push(input.call.id);
        return documents.read(input);
      },
      async decide(request) {
        const next = decisions[requests.length];
        requests.push(request);
        if (!next) throw Error("Unexpected extra decision");
        return next;
      },
    });
    expect(reads).toEqual(["single"]);
    expect(requests[0]?.messages[0]?.content).toContain("before any read_document");
    expect(requests[1]?.messages.slice(-2)).toMatchObject([
      { role: "tool", toolCallId: "first", content: expect.stringContaining("update_plan") },
      { role: "tool", toolCallId: "second", content: expect.stringContaining("update_plan") },
    ]);
    expect(requests[1]?.messages[0]?.content).toContain('"eligibleEvidence":{}');
  });

  it("returns prerequisite evidence then the ready delegation without dispatching either forbidden read", async ({ onTestFinished }) => {
    const { sessionId } = await start("Get a second review after checking the initial source");
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    const requests: ModelRequest[] = [];
    const reads: string[] = [];
    const call = (id: string, name: string, args: unknown) => ({ id, name, arguments: JSON.stringify(args) });
    const decisions = [
      reply("", [call("plan", "update_plan", {
        action: "create", goal: "Check records",
        stages: [
          { id: "source", document: "C", description: "Read C", assignee: "parent", criteria: ["cost"], dependsOn: [] },
          { id: "next", document: "A", description: "Review A", assignee: "reviewer", criteria: ["cost"], dependsOn: ["source"] },
        ],
      })]),
      reply("", [call("proof", "read_document", { document: "C" }), call("blocked", "read_document", { document: "A" })]),
      reply("", [call("done", "update_plan", { action: "complete", revision: 1, stageId: "source", evidence: ["proof"] })]),
      reply("", [call("hidden", "read_document", { document: "A" })]),
      reply("Stop here"),
    ];
    const agent: Runtime = {
      ...documents,
      extension: withApprovals(children),
      read(input) {
        reads.push(input.call.id);
        return documents.read(input);
      },
      async decide(request) {
        const next = decisions[requests.length];
        requests.push(request);
        if (!next) throw Error("Unexpected extra decision");
        return next;
      },
    };
    for (let step = 0; step < 20 && requests.length < decisions.length; step++) await runStep(pool, agent);
    expect(reads).toEqual(["proof"]);
    expect(requests[2]?.messages.at(-1)).toMatchObject({ role: "tool", toolCallId: "blocked" });
    expect(JSON.parse(requests[2]?.messages.at(-1)?.content ?? "{}")).toMatchObject({
      error: expect.stringContaining("update_plan"),
      blockedBy: ["source"],
      expectedArguments: { action: "complete", revision: 1, stageId: "source", evidence: ["proof"] },
    });
    expect(requests[3]?.tools.map((tool) => tool.name)).not.toContain("read_document");
    expect(requests[4]?.messages.at(-1)).toMatchObject({ role: "tool", toolCallId: "hidden" });
    expect(JSON.parse(requests[4]?.messages.at(-1)?.content ?? "{}")).toMatchObject({
      readyActions: [{ name: "run_agent", arguments: { stageId: "next", document: "A", task: "Review A" } }],
    });
  });

  it("offers a valid plan for a returning reviewer without sending an unplanned message", async ({ onTestFinished }) => {
    const { sessionId } = await start(comparePrompt);
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    const review = { ...documents, extension: withApprovals(children) };
    await drain({ ...review, async decide(request) {
      const decision = recordedReview(request);
      if (!decision) throw Error("Unexpected review");
      return decision;
    } });
    const reviewer = await pool.query(
      "update agent_children set expires_at=clock_timestamp() where root_id=$1 returning child_id", [sessionId],
    );
    const childId = z.uuid().parse(reviewer.rows[0]?.child_id);
    await admit(pool, owner, {
      sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text: "Have the same reviewer check the source",
    });
    const requests: ModelRequest[] = [];
    const decisions = [
      reply("", [{ id: "invalid", name: "update_plan", arguments: JSON.stringify({
        action: "create", goal: "Verify B",
        stages: [{ id: "B", document: "B", assignee: "reviewer", description: "Check B",
          dependsOn: ["assign-B"], freshReviewer: true, criteria: ["source"] }],
      }) }]),
      reply("", [{ id: "early", name: "send_message", arguments: JSON.stringify({ childId }) }]),
      reply("", [{ id: "read", name: "read_document", arguments: JSON.stringify({ document: "B" }) }]),
      reply("Stop here"),
    ];
    await drain({ ...review, async decide(request) {
      const decision = decisions[requests.length];
      requests.push(request);
      if (!decision) throw Error("Unexpected follow-up");
      return decision;
    } });
    expect(requests[0]?.messages[0]?.content).toContain('"phase":"expired"');
    expect(requests[0]?.messages[0]?.content).not.toContain("fresh stage");
    expect(requests[1]?.messages.at(-1)?.content).toContain("Retry update_plan");
    expect(requests[2]?.tools.map((tool) => tool.name)).not.toContain("send_message");
    const result = JSON.parse(requests[2]?.messages.at(-1)?.content ?? "{}");
    expect(result).toMatchObject({ error: expect.stringContaining("update_plan"), expectedArguments: {
      action: "create", stages: [{ id: "B", document: "B", assignee: "reviewer", dependsOn: [] }],
    } });
    expect(JSON.parse(requests[3]?.messages.at(-1)?.content ?? "{}")).toMatchObject({
      error: expect.stringContaining("update_plan"), expectedArguments: result.expectedArguments,
    });
    expect(requests[3]?.tools.map((tool) => tool.name)).not.toContain("send_message");
    expect(result.expectedArguments.stages[0]).not.toHaveProperty("freshReviewer");
    expect(requests[0]?.messages[0]?.content).toContain(JSON.stringify(result.expectedArguments));
    expect(applyPlan(pilotRunSchema.parse({}), result.expectedArguments)).toHaveProperty("accepted", true);
    expect((await pool.query("select from agent_requests where root_id=$1", [sessionId])).rowCount).toBe(1);
  });

  it("suggests only the cited handle and explains when that reviewer is closed", async ({ onTestFinished }) => {
    const { sessionId } = await start(comparePrompt);
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    const agent: Runtime = {
      ...documents, extension: withApprovals(children),
      async decide(request) {
        const decision = recordedReview(request);
        if (!decision) throw Error("Unexpected review");
        return decision;
      },
    };
    const enqueue = (text: string) => admit(pool, owner, {
      sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text,
    });
    await drain(agent);
    await enqueue(comparePrompt);
    await drain(agent);
    const rows = await pool.query(
      `select r.child_id from agent_requests r join agent_turns t on t.id=r.parent_turn
       where r.root_id=$1 and r.outcome='completed' order by t.position`, [sessionId],
    );
    const [earlier, latest] = z.tuple([z.uuid(), z.uuid()]).parse(rows.rows.map((row) => row.child_id));
    await enqueue("Ask the reviewer to confirm their citation");
    const lease = await claim(pool);
    if (!lease) throw Error("No follow-up");
    const state = pilotRunSchema.parse({});
    await transaction(pool, (db) => drainInputs(db, lease, state, agent));
    const prepare = () => transaction(pool, (db) => children.prepare(db, lease, state));
    const attempt = (childId: string) => ({
      id: "early", name: "send_message", arguments: JSON.stringify({ childId }),
    });
    const read = { id: "read", name: "read_document", arguments: JSON.stringify({ document: "B" }) };
    const both = await prepare();
    expect(both.explainUnavailable?.(read)).toContain("expectedArguments");
    expect(both.explainUnavailable?.(attempt(latest))).toContain("expectedArguments");
    expect(both.explainUnavailable?.(attempt(earlier))).not.toContain("expectedArguments");
    await transaction(pool, (db) => retire(db, sessionId, latest));
    const closed = await prepare();
    expect(closed.instructions).not.toContain("Example update_plan arguments for a repeat review of B");
    expect(closed.instructions).toContain("cited reviewer for B is unavailable");
    expect(closed.explainUnavailable?.(read)).toContain("unavailable");
    expect(closed.explainUnavailable?.(read)).not.toContain("expectedArguments");
    for (const childId of [earlier, latest]) {
      const denial = closed.explainUnavailable?.(attempt(childId));
      expect(denial).toContain("unavailable");
      expect(denial).not.toContain("expectedArguments");
    }
    const stage = { id: "B", document: "B", assignee: "reviewer", description: "Check B", criteria: ["source"], dependsOn: [] };
    expect(applyPlan(state, { action: "create", goal: "Check B", stages: [stage] })).toHaveProperty("accepted", true);
    await transaction(pool, (db) => retire(db, sessionId, earlier));
    const noReviewers = await prepare();
    expect(noReviewers.tools.map((tool) => tool.name)).toEqual([]);
    expect(noReviewers.instructions).toContain("partial");
    expect(applyPlan(state, {
      action: "revise", revision: 1, goal: "Check B", stages: [{ ...stage, freshReviewer: true }],
    })).toHaveProperty("accepted", true);
    expect((await prepare()).tools.map((tool) => tool.name)).toEqual(["run_agent"]);
  });

  it("prioritizes a hidden read's actual prerequisite over another independent reviewer", async ({ onTestFinished }) => {
    const { sessionId } = await start("Read B after a reviewer checks A, independently review C");
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    const parent: ModelRequest[] = [];
    const call = (id: string, name: string, args: unknown) => reply("", [{ id, name, arguments: JSON.stringify(args) }]);
    const stage = (document: string, assignee: string, dependsOn: string[]) => ({
      id: document, document, assignee, dependsOn, description: "Review " + document, criteria: ["cost"],
    });
    const agent: Runtime = {
      ...documents, extension: withApprovals(children),
      async decide(request) {
        if (request.messages[0]?.content.includes("independent reviewer of"))
          return request.messages.at(-1)?.role === "tool" ? reply("Reviewed") : call("read", "read_document", { document: "A" });
        parent.push(request);
        if (parent.length === 1) return call("plan", "update_plan", {
          action: "create", goal: "Review", stages: [stage("A", "reviewer", []), stage("B", "parent", ["A"]), stage("C", "reviewer", [])],
        });
        if (parent.length === 2) return call("proof", "run_agent", { stageId: "A", document: "A", task: "Check A" });
        if (request.messages.at(-1)?.role === "runtime") return call("blocked", "read_document", { document: "B" });
        if (request.messages.at(-1)?.content.includes("requestId")) {
          const receipt = z.object({ requestId: z.uuid() }).parse(JSON.parse(request.messages.at(-1)?.content ?? "{}"));
          return call("wait", "wait_agent", receipt);
        }
        return reply("Stop here");
      },
    };
    for (let step = 0; step < 35; step++) {
      await runStep(pool, agent);
      const last = parent.at(-1)?.messages.at(-1);
      if (last?.role === "tool" && last.toolCallId === "blocked") break;
    }
    expect(parent.at(-1)?.tools.map((tool) => tool.name)).not.toContain("read_document");
    expect(JSON.parse(parent.at(-1)?.messages.at(-1)?.content ?? "{}")).toMatchObject({
      blockedBy: ["A"], expectedArguments: { action: "complete", revision: 1, stageId: "A", evidence: ["proof"] },
    });
  });

  it("keeps a replacement delegated and never dispatches a blocked read", async ({ onTestFinished }) => {
    const { turnId, sessionId } = await start("Review a pair of records");
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    const reads: string[] = [];
    const requests: ModelRequest[] = [];
    const tools = (id: string, name: string, args: unknown) =>
      reply("", [{ id, name, arguments: JSON.stringify(args) }]);
    const stage = (document: string, assignee: string) => ({
      id: document, document, assignee, criteria: ["delivery"], description: "Review " + document, dependsOn: [],
    });
    const own = stage("A", "parent");
    const decisions = [
      tools("plan", "update_plan", { action: "create", goal: "pair", stages: [own, stage("B", "reviewer")] }),
      tools("forbidden", "read_document", { document: "B" }),
      tools("own", "read_document", { document: "A" }),
      reply("A is complete."),
      tools("complete", "update_plan", { action: "complete", revision: 1, stageId: "A", evidence: ["own"] }),
      tools("prior", "run_agent", { document: "B", task: "Review B", stageId: "B" }),
      tools("revision", "update_plan", {
        action: "revise", revision: 2, goal: "replacement",
        stages: [own, { ...stage("C", "parent"), freshReviewer: false }],
      }),
      tools("blocked", "read_document", { document: "C" }),
      tools("delegate", "run_agent", { document: "C", task: "Review C", stageId: "C" }),
    ];
    let steered = false;
    const runtime: Runtime = {
      ...documents,
      extension: children,
      read(input) {
        reads.push(input.call.id);
        return documents.read(input);
      },
      async decide(request) {
        if (request.messages[0]?.content.includes("independent reviewer of")) return reply("Review failed");
        const next = decisions[requests.length];
        requests.push(request);
        if (!next) throw Error("No more decisions");
        return next;
      },
    };
    for (let i = 0; i < 40; i++) {
      if (!(await runStep(pool, runtime))) break;
      const rows = await pool.query("select assignment from agent_requests where parent_turn=$1", [turnId]);
      if (!steered && rows.rowCount) {
        steered = true;
        await admit(pool, owner, {
          sessionId, lane: "next-step", requestId: crypto.randomUUID(),
          targetTurnId: turnId, changeGoal: true, text: "Replace the delegated record with C",
        });
      }
      if (rows.rowCount === 2) break;
    }
    expect(reads).toEqual(["own"]);
    expect(requests[1]?.tools.find((tool) => tool.name === "run_agent")?.parameters).toMatchObject({
      properties: { document: { enum: ["B"] } },
    });
    expect(requests[1]?.tools.find((tool) => tool.name === "read_document")?.parameters).toMatchObject({
      properties: { document: { enum: ["A"] } },
    });
    expect(requests[4]?.messages.at(-1)).toMatchObject({
      role: "system",
      content: expect.stringContaining('{"action":"complete","revision":1,"stageId":"A","evidence":["own"]}'),
    });
    expect(requests[7]?.tools.map((tool) => tool.name)).not.toContain("read_document");
    expect(requests[7]?.messages[0]?.content).toContain("Pilot Atlas");
    expect(requests[7]?.messages.some((message) => message.role === "tool" && message.toolCallId === "prior")).toBe(false);
    const parent = await pool.query("select state from agent_turns where id=$1", [turnId]);
    const saved = pilotRunSchema.parse(parent.rows[0]?.state);
    expect(saved.plan?.stages).toMatchObject([
      { id: "A", status: "completed", citations: ["A#1"] },
      { id: "C", status: "pending", assignee: "reviewer" },
    ]);
    expect(saved.history.filter((message) => message.role === "tool").map((message) => message.toolCallId))
      .toEqual(["plan", "forbidden", "own", "complete", "prior", "revision", "blocked", "delegate"]);
    expect(saved.evidence).toEqual({});
    expect((await pool.query(
      "select assignment,outcome from agent_requests where parent_turn=$1 order by assignment", [turnId],
    )).rows).toEqual([{ assignment: "B", outcome: "cancelled" }, { assignment: "C", outcome: null }]);
  });
  it("feeds back accepted and rejected baseline plan calls with their exact IDs", async () => {
    const { sessionId } = await start(duplicatePlan.request[0].content);
    const requests: ModelRequest[] = [];
    await drain({
      ...runtime,
      decide: async (request) => {
        requests.push(request);
        const next = [duplicatePlan.accepted, duplicatePlan.rejected][requests.length - 1];
        if (next)
          return reply(
            next.content,
            next.tool_calls.map((call) => ({ id: call.id, ...call.function })),
          );
        if (requests.length === 3)
          return reply("", [{ id: "read", name: "search_products", arguments: "{}" }]);
        if (requests.length === 4)
          return reply("", [
            {
              id: "finish",
              name: "update_plan",
              arguments: JSON.stringify({
                action: "complete",
                revision: 1,
                stageId: "stock",
                evidence: ["read"],
              }),
            },
          ]);
        return reply("Final");
      },
    });
    const responses = requests[2]?.messages
      .filter((message) => message.role === "tool")
      .map((m) => ({ id: m.toolCallId, result: JSON.parse(m.content) }));
    expect(responses).toMatchObject([
      { id: "plan-1", result: { accepted: true, plan: { revision: 1 } } },
      { id: "plan-2", result: { error: "plan already exists", plan: { revision: 1 } } },
    ]);
    const messages = requests[1]?.messages.filter((message) => message.role !== "system");
    expect(messages?.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(
      (await events(pool, owner, sessionId, 0))?.filter((e) => e.kind === "completed").map((e) => e.text),
    ).toEqual(["Final"]);
  });
  it("records a wholly superseded decision and only sends the follow-up to the next turn", async () => {
    const { sessionId, turnId } = await start(interruptedSearch.request[0].content);
    const requests: ModelRequest[] = [];
    const reads: string[] = [];
    await drain({
      ...runtime,
      read: async (input) => {
        reads.push(input.call.id);
        return runtime.read(input);
      },
      decide: async (request) => {
        requests.push(request);
        if (requests.length === 1) {
          for (const input of interruptedSearch.duringGeneration) {
            await admit(pool, owner, {
              sessionId,
              requestId: crypto.randomUUID(),
              lane: input.lane,
              text: input.text,
              targetTurnId: turnId,
            });
          }
          return reply(
            "",
            interruptedSearch.superseded.tool_calls.map((call) => ({ id: call.id, ...call.function })),
          );
        }
        return reply(requests.length === 2 ? "Hello." : "Summary.");
      },
    });
    expect(reads).toEqual([]);
    expect(requests[1]?.messages.filter((m) => m.role !== "system")).toEqual(interruptedSearch.nextRequest);
    expect(requests[2]?.messages.filter((m) => m.role !== "system").map((m) => m.content)).toEqual([
      "List products",
      "Stop",
      "Just say hello",
      "Hello.",
      "Summarize.",
    ]);
    const row = await pool.query("select state from agent_turns where id=$1", [turnId]);
    expect(
      runSchema.parse(z.object({ state: z.unknown() }).parse(row.rows[0]).state).journal[0],
    ).toMatchObject({
      superseded: true,
      operations: [{ status: "done" }],
    });
  });
  it("gives a queued summary the visible parent failure without an incomplete provider exchange", async () => {
    const { sessionId } = await start("Check availability");
    await admit(pool, owner, {
      sessionId,
      lane: "next-turn",
      requestId: crypto.randomUUID(),
      text: "Summarize.",
    });
    const requests: ModelRequest[] = [];
    await drain({
      ...runtime,
      decide: async (request) => {
        if (request.messages.at(-1)?.content === "Summarize.") {
          requests.push(request);
          return reply("The check failed.");
        }
        if (request.messages.at(-1)?.content === "Check availability")
          return reply("Looking up stock", [{ id: "stock", name: "search_products", arguments: "{}" }]);
        return {
          ...reply("Checking", [{ id: "partial", name: "search_products", arguments: "{}" }]),
          metadata: { provider: "\u0000" },
        };
      },
    });
    const failure = "I couldn't complete this task within the available resources.";
    const timeline = await events(pool, owner, sessionId, 0);
    expect(timeline?.filter((event) => event.kind === "failed").map((event) => event.text)).toEqual([
      failure,
    ]);
    expect(requests.map(({ messages }) => messages.filter((message) => message.role !== "system"))).toEqual([
      [
        { role: "user", content: "Check availability" },
        { role: "assistant", content: failure, toolCalls: [] },
        { role: "user", content: "Summarize." },
      ],
    ]);
  });
  it("renders only a simple, unsteered summary of the immediately preceding verified comparison", async ({ onTestFinished }) => {
    const { sessionId } = await start(comparePrompt);
    onTestFinished(async () => {
      await closeSession(pool, owner, sessionId);
    });
    await drain({ ...documents, extension: recordedChildren, async decide(request) {
      const decision = recordedReview(request);
      if (!decision) throw Error("Unexpected comparison");
      return decision;
    } });
    await admit(pool, owner, {
      sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text: "Please recap the comparison.",
    });
    const lease = await claim(pool);
    if (!lease) throw Error("Missing follow-up");
    const state = pilotRunSchema.parse({});
    await transaction(pool, (db) => drainInputs(db, lease, state, { ...runtime, extension: recordedChildren }));
    const draft = "Pilot A was cancelled, while the shipping project took 12 days, cost $420 and needed two reviewers.";
    const publish = (overrides = {}) => transaction(pool, (db) =>
      recordedChildren.finish(db, lease, { ...state, ...overrides }, { kind: "finish", text: draft }),
    );
    expect(await publish()).toEqual({ kind: "finish", text:
      "A §1. Pilot Atlas delivered in 12 days, cost $420 and required two reviewers. B §1. Pilot Birch delivered in 17 days, cost $370 and required three reviewers.",
    });
    for (const overrides of [
      { previousTurnFailed: true }, { previousCitations: ["A#1"] }, { toolCount: 1 },
      { history: [...state.history, { role: "user", content: "Include prices only" }] },
      { history: [...state.history.slice(0, state.turnStart), { role: "user", content: "Recap in a table" }] },
    ]) expect(await publish(overrides)).toEqual({ kind: "finish", text: draft });
    expect(await transaction(pool, (db) => recordedChildren.finish(db, lease, state, { kind: "fail", text: draft })))
      .toEqual({ kind: "fail", text: draft });
    expect(state.evidence).toEqual({});
  });

  it("keeps confirmed review references in a failed turn summary without reusing findings or grants", async () => {
    const { sessionId } = await start(comparePrompt);
    await admit(pool, owner, {
      sessionId,
      lane: "next-turn",
      requestId: crypto.randomUUID(),
      text: summaryPrompt,
    });
    const summaries: ModelRequest[] = [];
    await drain({
      ...documents,
      extension: children,
      async decide(request) {
        if (request.messages.at(-1)?.content === summaryPrompt) {
          summaries.push(request);
          return reply("The comparison failed after the review.");
        }
        if (request.messages.some((message) => message.role === "runtime"))
          throw Error("Provider failed after the review arrived");
        const decision = recordedReview(request);
        if (!decision) throw Error("Unexpected request");
        return decision;
      },
    });
    expect(summaries).toHaveLength(1);
    expect(summaries.map((request) => recordedReview(request)?.message.content)).toEqual([
      "The comparison failed. Completed reviews covered B#1.",
    ]);
    const messages = summaries[0]?.messages;
    expect(messages?.[0]?.content).toContain("The preceding turn failed");
    expect(messages?.[0]?.content).toContain('"eligibleEvidence":{}');
    expect(messages?.[0]?.content).toContain('"plan":null');
    expect(JSON.stringify(messages)).not.toMatch(/Birch|Atlas|assign-B|source-A/);
    expect(messages?.[0]?.content).toContain(
      '"previousTurnReviews":[{"document":"B","status":"completed","evidenceRefs":["B#1"]}]',
    );
  });
  it("recovers a durable decision and preserves the first read when steering interrupts the second", async () => {
    const { sessionId, turnId } = await start("Read A and B");
    const reads: string[] = [];
    const calls = ["a", "b", "c"].map((id) => ({ id, name: "search_products", arguments: "{}" }));
    const requests: ModelRequest[] = [];
    const agent = {
      ...runtime,
      decide: async (request: ModelRequest) => {
        requests.push(request);
        return requests.length === 1 ? reply("checking", calls) : reply("Revised");
      },
      read: async (input: Parameters<Runtime["read"]>[0]) => {
        reads.push(input.call.id);
        if (input.call.id === "b")
          await admit(pool, owner, {
            sessionId,
            lane: "next-step",
            targetTurnId: turnId,
            requestId: crypto.randomUUID(),
            text: "Replace B",
            changeGoal: true,
          });
        return runtime.read(input);
      },
    };
    while (!requests.length) await runStep(pool, agent);
    const crashed = await claim(pool, 0);
    expect(crashed?.id).toEqual(turnId);
    await drain(agent);
    expect(reads).toEqual(["a", "b"]);
    expect(requests[1]?.messages.filter((m) => m.role === "tool").map((m) => m.toolCallId)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(requests[1]?.messages.at(-1)?.content).toBe("Replace B");
    expect(
      (await events(pool, owner, sessionId, 0))?.filter((e) => e.kind === "completed").map((e) => e.text),
    ).toEqual(["Revised"]);
  });
  it("resumes a started read under the same operation ID without rerunning completed siblings", async () => {
    const { turnId, sessionId } = await start("Check two records");
    const calls = ["left", "right"].map((id) => ({ id, name: "search_products", arguments: "{}" }));
    const ids: string[] = [];
    let generations = 0;
    const agent: Runtime = {
      ...runtime,
      decide: async () => (++generations === 1 ? reply("Checking", calls) : reply("Done")),
      read: async (input) => {
        ids.push(input.operationId);
        if (ids.length === 2) {
          await pool.query("update agent_turns set lease_until=clock_timestamp() where id=$1", [turnId]);
        }
        return runtime.read(input);
      },
    };
    await drain(agent);
    expect(ids).toHaveLength(3);
    expect(ids[0]).not.toEqual(ids[1]);
    expect(ids[1]).toEqual(ids[2]);
    const saved = await pool.query("select state from agent_turns where id=$1", [turnId]);
    const state = runSchema.parse(z.object({ state: z.unknown() }).parse(saved.rows[0]).state);
    expect(state.journal[0]?.operations.map((entry) => entry.attempts)).toEqual([1, 2]);
    expect((await events(pool, owner, sessionId, 0))?.filter((e) => e.kind === "completed")).toHaveLength(1);
  });
  it("aborts an in-flight decision on steering and omits outdated dispatch", async () => {
    const { sessionId, turnId } = await start("first");
    let aborted = false;
    let first = true;
    await drain({
      ...runtime,
      decide: async ({ signal }) => {
        if (!first) return reply("Revised");
        first = false;
        await admit(pool, owner, {
          sessionId,
          lane: "next-step",
          targetTurnId: turnId,
          text: "second",
          requestId: crypto.randomUUID(),
        });
        if (!signal) throw Error("missing cancellation");
        await Promise.race([
          new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true })),
          new Promise((resolve) => setTimeout(resolve, 750)),
        ]);
        aborted = signal.aborted;
        return reply("Stale");
      },
    });
    expect(aborted).toBe(true);
    expect(
      (await events(pool, owner, sessionId, 0))?.filter((e) => e.kind === "completed").map((e) => e.text),
    ).toEqual(["Revised"]);
  });
  it("rejects invalid jsonb before checkpointing nested metadata, arguments and read output", async () => {
    const { sessionId } = await start("Review");
    let count = 0;
    const requests: ModelRequest[] = [];
    await drain({
      ...runtime,
      decide: async (request) => {
        requests.push(request);
        count++;
        if (count === 1) return { ...reply("bad"), metadata: { provider: "\u0000" } };
        if (count === 2)
          return { message: { ...reply("bad").message, reasoningDetails: [{ nested: ["\ud800"] }] } };
        if (count === 3)
          return reply("", [
            {
              id: "bad",
              name: "update_plan",
              arguments: JSON.stringify({ action: "create", goal: "\u0000", stages: [] }),
            },
          ]);
        if (count === 4) return reply("", [{ id: "r", name: "search_products", arguments: "{}" }]);
        return reply("Safe");
      },
      read: async () => ({ text: "unsafe\u0000", evidenceRefs: ["X"] }),
    });
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.text).toBe("Safe");
    expect(
      requests
        .at(-1)
        ?.messages.filter((m) => m.role === "tool")
        .map((m) => m.content),
    ).toEqual([expect.stringContaining("invalid"), expect.stringContaining("read failed")]);
  });

  it("charges a prepaid child against the parent before either can generate", async () => {
    const parent = await start("Parent");
    const child = await start("Child");
    await pool.query("update agent_sessions set root_id=$1 where id=$2", [parent.sessionId, child.sessionId]);
    const agent = {
      ...runtime,
      limits: {
        tools: 4,
        steps: 2,
        retries: 1,
        revisions: 1,
        durationMs: 60000,
        spend: 0.25,
        reservation: 0.25,
      },
    };
    await runStep(pool, agent);
    expect(await transaction(pool, (db) => reserveChild(db, parent.turnId, child.turnId))).toBe(true);
    await drain(agent);
    expect((await events(pool, owner, parent.sessionId, 0))?.at(-1)?.kind).toBe("failed");
    expect(await events(pool, owner, child.sessionId, 0)).toBeUndefined();
    const result = await pool.query(
      "select kind from agent_events where turn_id=$1 order by seq desc limit 1",
      [child.turnId],
    );
    expect(result.rows).toEqual([{ kind: "completed" }]);
  });

  it("keeps family overspend terminal after another in-flight reservation refunds", async () => {
    const parent = await start("Refund");
    const child = await start("Overrun");
    await pool.query(
      "update agent_turns set scheduled_at=clock_timestamp()+interval '1 minute' where id=$1",
      [child.turnId],
    );
    await pool.query("update agent_sessions set root_id=$1 where id=$2", [parent.sessionId, child.sessionId]);
    const agent: Runtime = {
      ...runtime,
      limits: {
        tools: 4,
        steps: 8,
        retries: 1,
        revisions: 1,
        durationMs: 60000,
        spend: 0.5,
        reservation: 0.25,
      },
      decide: async ({ messages }) => {
        const last = messages.at(-1);
        if (last?.content === "Refund") {
          expect(await transaction(pool, (db) => reserveChild(db, parent.turnId, child.turnId))).toBe(true);
          await runStep(pool, agent);
          await runStep(pool, agent);
          return {
            ...reply("", [{ id: "after", name: "search_products", arguments: "{}" }]),
            usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 },
          };
        }
        return { ...reply("Child result"), usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.6 } };
      },
    };
    await runStep(pool, agent);
    await drain(agent);
    const result = await pool.query("select budget,state from agent_turns where id=$1", [parent.turnId]);
    expect(result.rows[0].budget.remainingSpend).toBe(0);
    expect(result.rows[0].state.toolCount).toBe(0);
    expect((await events(pool, owner, parent.sessionId, 0))?.at(-1)?.kind).toBe("failed");
  });

  it("renews only the current live lease while a slow model is still working", async () => {
    const { turnId } = await start("Slow generation");
    await runStep(pool, runtime);
    await runStep(pool, {
      ...runtime,
      async decide() {
        await pool.query("update agent_turns set lease_until = clock_timestamp() + interval '1 second' where id=$1", [turnId]);
        await pool.query("select pg_sleep(1.3)");
        const competing = await claim(pool);
        return reply(competing ? "lost" : "held");
      },
    });
    const result = await pool.query("select state from agent_turns where id=$1", [turnId]);
    const state = runSchema.parse(result.rows[0].state);
    expect(state.journal.at(-1)?.message.content).toBe("held");
    await drain(runtime);
  });
});
