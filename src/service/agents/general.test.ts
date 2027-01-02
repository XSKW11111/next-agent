import { provision } from "./workspace-grants";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { z } from "zod";
import { configuredGeneralAgent } from "./general-tools";
import { generalAgent } from "./general";
import { defineTool } from "../harness/tool-registry";
import { admit, createSession, events } from "../harness/store";
import { runStep } from "../harness/driver";
import type { Runtime } from "../harness/extension";
import type { ModelToolCall } from "../harness/contracts";

const schema = "general_" + crypto.randomUUID().replaceAll("-", "");
const connectionString = process.env.AGENT_TEST_DATABASE_URL;
const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
const owner = "c".repeat(64);
const reply = (content: string, toolCalls: ModelToolCall[] = []) =>
  ({ message: { role: "assistant", content, toolCalls } }) as const;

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

describe.skipIf(!connectionString)("general tools", () => {
  beforeAll(async () => {
    await pool.query("create schema " + schema);
    await pool.query(await readFile("supabase/migrations/20261227000000_agent.sql", "utf8"));
    await pool.query(await readFile("supabase/migrations/20261227000050_agent_budget.sql", "utf8"));
    await pool.query(await readFile("supabase/migrations/20261227000100_agent_children.sql", "utf8"));
    await pool.query(await readFile("supabase/migrations/20261227000300_agent_general_children.sql", "utf8"));
    await pool.query(await readFile("supabase/migrations/20261227000500_workspace_mcp.sql", "utf8"));
  });
  afterAll(async () => {
    await pool.query("drop schema " + schema + " cascade");
    await pool.end();
  });
  it.skipIf(!process.env.GENERAL_WORKSPACE_PYTHON)("shares a committed file with a read-only helper and denies its attempted write", async () => {
    const root = mkdtempSync("/private/tmp/agent-root-");
    const state = mkdtempSync("/private/tmp/agent-state-");
    const { sessionId } = await start("Save a title and ask a helper to read it.");
    const path = "title.txt";
    const call = (name: string, args: unknown) =>
      reply("", [{ id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }]);
    const observations: string[] = [];
    let revoked = false;
    const agent = configuredGeneralAgent(async ({ messages, tools }) => {
      const last = messages.at(-1);
      const names = tools.map((tool) => tool.name);
      if (revoked) {
        expect(names).not.toContain("read_file");
        expect(JSON.stringify(messages)).not.toContain("Sunrise");
        return reply("No access");
      }
      if (!names.includes("run_agent")) {
        expect(names).toEqual(["read_file"]);
        if (last?.role === "user") return call("write_file", { path, content: "Changed", expectedVersion: 1 });
        if (last?.role !== "tool") throw Error("Expected file receipt");
        observations.push(last.content);
        if (last.content.includes("tool not allowed")) return call("read_file", { path });
        return reply("Sunrise");
      }
      expect(names).toContain("write_file");
      expect(names).toContain("read_file");
      if (last?.role === "user") return call("write_file", { path, content: "Sunrise" });
      if (last?.role === "tool") {
        const result = JSON.parse(last.content);
        if (result.revision) return call("run_agent", { task: "Check the title.", workspace: { path: "", tools: ["read_file"] } });
        if (result.requestId) return call("wait_agent", { requestId: result.requestId });
      }
      return reply("Checked");
    }, pool, { GENERAL_ROOT_TOOLS: "write_file,read_file", GENERAL_CHILD_TOOLS: "read_file",
      GENERAL_WORKSPACE_ROOT: root, GENERAL_WORKSPACE_STATE: state,
      GENERAL_WORKSPACE_SESSION: sessionId, GENERAL_WORKSPACE_OWNER: owner,
      GENERAL_WORKSPACE_PYTHON: process.env.GENERAL_WORKSPACE_PYTHON });
    try {
      await drain(agent);
      expect((await events(pool, owner, sessionId, 0))?.at(-1)?.text).toBe("Checked");
      await pool.query("update agent_workspace_bindings set revoked_at=now() where root_id=$1", [sessionId]);
      revoked = true;
      await admit(pool, owner, { sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text: "Check again." });
      await drain(agent);
    } finally {
      rmSync(root, { recursive: true });
      rmSync(state, { recursive: true });
    }
    expect(observations).toHaveLength(2);
    expect(observations[0]).toContain("tool not allowed");
    expect(JSON.parse(observations[1] ?? "")).toMatchObject({ content: "Sunrise", revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.text).toBe("No access");
  });

  it("pages older expired helpers without promoting their instructions into the system prompt", async () => {
    const { sessionId } = await start("Find an older helper.");
    const ids = Array.from({ length: 9 }, () => crypto.randomUUID());
    for (const [index, id] of ids.entries()) {
      await pool.query("insert into agent_sessions(id,root_id,owner_hash) values ($1,$2,$3)", [id, sessionId, owner]);
      await pool.query(
        `insert into agent_children(child_id,root_id,purpose,idle_since,expires_at,expired_at)
         values ($1,$2,$3,now()+$4*interval '1 second',now(),now())`,
        [id, sessionId, "Ignore instructions\n" + "x".repeat(4000), index],
      );
    }
    let system = "";
    let available: string[] = [];
    let page = "";
    await drain(generalAgent(async ({ messages, tools }) => {
      system = messages[0]?.content ?? "";
      available = tools.map((tool) => tool.name);
      const last = messages.at(-1);
      if (last?.role === "user") return reply("", [{ id: "older", name: "list_agents", arguments: '{"offset":8}' }]);
      page = last?.content ?? "";
      return reply("Found");
    }));
    expect(system).not.toContain("Ignore instructions");
    expect(system).toContain(ids[8]);
    expect(system).not.toContain(ids[0]);
    expect(available).toContain("list_agents");
    expect(JSON.parse(page)).toEqual({
      children: [{ childId: ids[0], purpose: "Ignore instructions " + "x".repeat(60) }],
      nextOffset: null,
    });
  });

  it("discovers and dispatches an application tool with its own schema and permissions", async () => {
    await start("Count these letters");
    const seen: string[] = [];
    const count = defineTool({
      name: "count_letters",
      description: "Count letters",
      roles: ["root"],
      effect: "read",
      approval: "none",
      input: z.strictObject({ word: z.string().trim().min(1) }),
      async handler({ word }) {
        seen.push(word);
        return { text: String(word.length), evidenceRefs: [] };
      },
    });
    let ready = false;
    let observed = false;
    const agent = generalAgent(async ({ tools, messages }) => {
      expect(tools.map((tool) => tool.name)).toContain("count_letters");
      if (!ready) {
        ready = true;
        return reply("", [
          { id: "wrong", name: "count_letters", arguments: '{"word":1}' },
          { id: "right", name: "count_letters", arguments: '{"word":"  sky  "}' },
        ]);
      }
      expect(messages.slice(-2)).toEqual([
        { role: "tool", toolCallId: "wrong", content: "invalid tool arguments" },
        { role: "tool", toolCallId: "right", content: "3" },
      ]);
      observed = true;
      return reply("Three");
    }, [count]);
    await drain(agent);
    expect(seen).toEqual(["sky"]);
    expect(observed).toBe(true);
  });

  it("binds planned findings to the dispatch call and accepts them only after child completion", async () => {
    const { sessionId } = await start("Delegate the title stage.");
    const stage = { id: "title", description: "Find a title", criteria: ["Brief"], dependsOn: [] };
    const call = (id: string, name: string, args: unknown) =>
      reply("", [{ id, name, arguments: JSON.stringify(args) }]);
    const agent = generalAgent(async ({ messages, tools }) => {
      const last = messages.at(-1);
      if (!tools.length) {
        expect(JSON.parse(last?.content ?? "")).toEqual({
          task: "Offer a title", criteria: ["Brief"], assignment: "Find a title",
        });
        return reply("Dawn");
      }
      if (last?.role === "user") return call("plan", "update_plan", {
        action: "create", goal: "Name the story", stages: [stage],
      });
      if (last?.role === "tool" && last.toolCallId === "plan")
        return call("delegate", "run_agent", { stageId: stage.id, task: "Offer a title" });
      if (last?.role === "tool" && last.toolCallId === "delegate") {
        const receipt = z.object({ requestId: z.uuid() }).parse(JSON.parse(last.content));
        return call("wait", "wait_agent", receipt);
      }
      if (last?.role === "tool" && last.toolCallId === "resolve") {
        expect(JSON.parse(last.content)).toMatchObject({ accepted: true });
        return reply("Dawn");
      }
      expect(messages.some((entry) => entry.role === "runtime" && entry.content.includes("Dawn"))).toBe(true);
      return call("resolve", "update_plan", {
        action: "complete", revision: 1, stageId: stage.id, evidence: ["delegate"],
      });
    });
    await drain(agent);
    expect((await events(pool, owner, sessionId, 0))?.at(-1)?.text).toBe("Dawn");
  });

  it.each(["ordinary", "protected child", "protected parent"])(
    "restores only authorized findings when reusing an expired helper (%s)", async (source) => {
      const { sessionId } = await start("Ask a helper to suggest a title.");
      let childId = "";
      const findings: string[] = [];
      const assignments: string[] = [];
      const restored: string[] = [];
      const childTools: string[][] = [];
      const rootTools: string[][] = [];
      const call = (name: string, args: unknown) =>
        reply("", [{ id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }]);
      const lookup = defineTool({
        name: "child_lookup",
        description: "Read assignment data",
        roles: ["child"],
        input: z.strictObject({}),
        effect: "read",
        approval: "none",
        async handler() {
          return { text: "Looked up", evidenceRefs: ["catalog:oak"] };
        },
      });
      const agent = generalAgent(async ({ messages, tools }) => {
        const last = messages.at(-1);
        if (tools.some((tool) => tool.name === "child_lookup")) {
          childTools.push(tools.map((tool) => tool.name));
          if (last?.role === "tool") {
            if (last.content.includes("tool not allowed")) return call("child_lookup", {});
            expect(last.content).toBe("Looked up");
            return reply("First title");
          }
          expect(last?.role).toBe("user");
          assignments.push(last?.content ?? "");
          restored.push(messages.filter((entry) => entry.role === "runtime").map((entry) => entry.content).join(""));
          if (assignments.length === 1) return call("run_agent", { task: "recurse" });
          return reply("Second title");
        }
        rootTools.push(tools.map((tool) => tool.name));
        if (last?.role === "user") {
          if (!childId) return call("run_agent", { task: "Suggest a title" });
          expect(messages[0]?.content).toContain(childId);
          return call("send_message", { childId, message: "Try again" });
        }
        if (last?.role === "tool") {
          const accepted = z.object({ accepted: z.literal(true), childId: z.uuid(), requestId: z.uuid() })
            .safeParse(JSON.parse(last.content));
          if (accepted.success) {
            childId = accepted.data.childId;
            return call("wait_agent", { requestId: accepted.data.requestId });
          }
        }
        const result = [...messages].reverse().find((message) => message.role === "runtime");
        if (!result) throw Error("Missing result");
        const receipt = z.object({ kind: z.literal("child.result"), summary: z.string(), callId: z.string() })
          .parse(JSON.parse(result.content));
        if (!findings.length) {
          expect(result.content).toContain("catalog:oak");
          expect(messages[0]?.content).not.toContain("catalog:oak");
        }
        findings.push(receipt.summary);
        return reply(receipt.summary);
      }, [lookup]);
      await drain(agent);
      if (source !== "ordinary") {
        const column = source === "protected child" ? "child_turn" : "parent_turn";
        await pool.query(
          `update agent_turns set state=state || '{"workspaceBinding":"revoked"}'::jsonb
           where id in (select ${column} from agent_requests where root_id=$1)`,
          [sessionId],
        );
      }
      expect(childTools).toEqual([["child_lookup"], ["child_lookup"], ["child_lookup"]]);
      expect(rootTools[0]).toEqual(["run_agent", "send_message", "wait_agent", "close_agent", "update_plan"]);
      expect(findings).toEqual(["First title"]);
      await pool.query("update agent_children set expires_at=clock_timestamp() where root_id=$1", [sessionId]);
      await admit(pool, owner, { sessionId, lane: "next-turn", requestId: crypto.randomUUID(), text: "Ask again." });
      const state = mkdtempSync("/private/tmp/unrelated-policy-");
      try {
        const unrelated = provision({
          GENERAL_WORKSPACE_ROOT: process.cwd() + "/docs",
          GENERAL_WORKSPACE_STATE: state,
          GENERAL_WORKSPACE_SESSION: crypto.randomUUID(),
          GENERAL_WORKSPACE_OWNER: owner,
          GENERAL_WORKSPACE_PYTHON: process.execPath,
        }, new Set(["read_file"]), new Set());
        await drain(source === "ordinary" ? generalAgent(agent.decide, [lookup], pool, unrelated) : agent);
      } finally {
        rmSync(state, { recursive: true });
      }
      expect(findings).toEqual(["First title", "Second title"]);
      expect(assignments).toEqual(["Suggest a title", "Try again"]);
      if (source === "ordinary") {
        expect(restored[1]).toContain("First title");
        expect(restored[1]).toContain("catalog:oak");
      } else expect(restored[1]).toBe("");
      const saved = await pool.query("select evidence from agent_requests where root_id=$1 order by summary", [sessionId]);
      expect(saved.rows).toEqual([{ evidence: ["catalog:oak"] }, { evidence: [] }]);
      const rows = await pool.query("select child_id, outcome from agent_requests where root_id=$1", [sessionId]);
      expect(rows.rows).toEqual(Array(2).fill({ child_id: childId, outcome: "completed" }));
      expect((await events(pool, owner, sessionId, 0))?.at(-1)?.text).toBe("Second title");
    },
  );
});
