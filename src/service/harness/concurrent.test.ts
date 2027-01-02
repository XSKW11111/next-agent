import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { z } from "zod";
import { it, expect, afterAll, beforeAll, describe } from "vitest";
import { admit, createSession, events } from "./store";
import { closeSession } from "./child-directory";
import { children } from "../agents/pilot/children";
import { documents } from "../agents/pilot/documents";
import { recordedReview } from "../agents/pilot/recorded-review";
import { runStep, type Runtime } from "./driver";
import type { ModelDecision } from "./contracts";
import { runSchema } from "../agents/pilot/state";

const schema = "race_" + crypto.randomUUID().replaceAll("-", "");
const connectionString = process.env.AGENT_TEST_DATABASE_URL;
const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
const owner = "c".repeat(64);

function action(name: string, id: string, args: unknown) {
  return { id, name, arguments: JSON.stringify(args) };
}

describe.skipIf(!connectionString)("independent assignments", () => {
  beforeAll(async () => {
    await pool.query("create schema " + schema);
    for (const file of [
      "20261227000000_agent",
      "20261227000050_agent_budget",
      "20261227000100_agent_children",
    ]) {
      await pool.query(await readFile("supabase/migrations/" + file + ".sql", "utf8"));
    }
  });
  afterAll(async () => {
    await pool.query("drop schema " + schema + " cascade");
    await pool.end();
  });

  it.each(["complete", "partial", "cancel", "reclaim"])(
    "overlaps independent decisions and handles %s delivery once",
    async (mode) => {
      const sessionId = crypto.randomUUID();
      await createSession(pool, sessionId, owner);
      const parent = await admit(pool, owner, {
        sessionId,
        lane: "next-turn",
        requestId: crypto.randomUUID(),
        text: "review",
      });
      if ("error" in parent) throw Error(parent.error);
      const reviewers = new Set<string>();
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let attempt = 0;
      let expired = false;
      const runtime: Runtime = {
        ...documents,
        extension: children,
        async decide(request): Promise<ModelDecision> {
          const child = request.messages[0]?.content.match(/independent reviewer of ([AB])/)?.[1];
          if (child) {
            reviewers.add(child);
            if (reviewers.size === 2) {
              if (mode === "cancel") await closeSession(pool, owner, sessionId);
              release();
            }
            await gate;
            if (mode === "reclaim" && child === "B" && !expired) {
              expired = true;
              const stale = await pool.query(
                "update agent_turns set lease_until=clock_timestamp()-interval '1 second' where id=(select child_turn from agent_requests where parent_turn=$1 and assignment='B') and status='running'",
                [parent.turnId],
              );
              if (!stale.rowCount) throw Error("No active B lease");
              return { message: { role: "assistant", content: "stale", toolCalls: [] } };
            }
            if (child === "B" && mode === "partial") throw Error("simulated outage");
            const decision = recordedReview(request);
            if (!decision) throw Error("unrecognized reviewer");
            return decision;
          }
          const results = request.messages.filter((message) => message.role === "tool");
          const has = (id: string) => results.some((message) => message.toolCallId === id);
          const requestTools = (...toolCalls: ModelDecision["message"]["toolCalls"]) => ({
            message: { role: "assistant" as const, content: "", toolCalls },
          });
          const plan = (id: string, args: unknown) => requestTools(action("update_plan", id, args));
          if (!has("plan"))
            return plan("plan", {
              action: "create",
              goal: "review",
              stages: ["A", "B"].map((id) => ({
                id,
                document: id,
                description: "Review " + id,
                criteria: ["cite"],
                dependsOn: [],
              })),
            });
          if (!has("A"))
            return requestTools(
              ...["A", "B"].map((document) =>
                action("run_agent", document, {
                  stageId: document,
                  document,
                  task: "Read and cite " + document,
                }),
              ),
            );
          for (const id of ["A", "B"]) {
            if (has("done" + id)) continue;
            const tool = results.find((result) => result.toolCallId === id);
            if (!tool) throw Error("missing receipt");
            const { requestId } = z.object({ requestId: z.uuid() }).parse(JSON.parse(tool.content));
            const result = request.messages.find(
              (message) => message.role === "runtime" && message.content.includes(requestId),
            );
            if (!result) return requestTools(action("wait_agent", "wait" + ++attempt, { requestId }));
            const { outcome } = z.object({ outcome: z.string() }).parse(JSON.parse(result.content));
            const resolution =
              outcome === "completed"
                ? { action: "complete", evidence: [id] }
                : { action: "partial", evidence: [], gap: "Reviewer unavailable" };
            return plan("done" + id, { ...resolution, stageId: id, revision: id === "A" ? 1 : 2 });
          }
          return {
            message: {
              role: "assistant",
              content: mode === "partial" ? "A available, B unavailable." : "A and B available.",
              toolCalls: [],
            },
          };
        },
      };
      const work = async () => {
        for (let n = 0; n < 70; n++) {
          if (!(await runStep(pool, runtime))) return;
        }
        throw Error("worker did not become idle");
      };
      const first = work();
      await expect.poll(() => reviewers.size, { timeout: 5000 }).toBe(1);
      const second = work();
      await Promise.all([first, second]);
      expect(reviewers.size).toBe(2);
      await work();
      const results = await pool.query(
        "select assignment,outcome from agent_requests where parent_turn=$1 order by assignment",
        [parent.turnId],
      );
      if (mode === "cancel") {
        expect(results.rows).toEqual([
          { assignment: "A", outcome: "cancelled" },
          { assignment: "B", outcome: "cancelled" },
        ]);
        expect(
          (
            await pool.query("select from agent_inbox where turn_id=$1 and payload->>'kind'='child.result'", [
              parent.turnId,
            ])
          ).rowCount,
        ).toBe(0);
        return;
      }
      if (mode === "reclaim") {
        expect(expired).toBe(true);
        expect(
          (
            await pool.query("select summary from agent_requests where parent_turn=$1 and assignment='B'", [
              parent.turnId,
            ])
          ).rows,
        ).toEqual([{ summary: expect.stringContaining("Birch") }]);
      }
      expect(results.rows).toEqual([
        { assignment: "A", outcome: "completed" },
        { assignment: "B", outcome: mode === "partial" ? "failed" : "completed" },
      ]);
      expect(
        (
          await pool.query("select from agent_inbox where turn_id=$1 and payload->>'kind'='child.result'", [
            parent.turnId,
          ])
        ).rowCount,
      ).toBe(2);
      const turn = await pool.query("select state from agent_turns where id=$1", [parent.turnId]);
      const state = runSchema.parse(turn.rows[0].state);
      expect(state.plan?.stages.map((row) => row.status)).toEqual([
        "completed",
        mode === "partial" ? "partial" : "completed",
      ]);
      expect((await events(pool, owner, sessionId, 0))?.filter((row) => row.kind === "completed")).toHaveLength(
        1,
      );
    },
    15000,
  );
});
