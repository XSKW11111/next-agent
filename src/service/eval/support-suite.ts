import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { z } from "zod";
import type { Decide } from "../harness/contracts";
import { runStep } from "../harness/driver";
import { admit, createSession, events } from "../harness/store";
import { runSchema } from "../harness/state";
import { scoredLiveCases, type LiveTrialTrace } from "./live-cases";
import { supportRuntime } from "../agents/support/runtime";
import { supportFixture } from "./support-fixture";
import { inspectTurn, sumKnown, type Trial } from "./inspect-turn";
import { finalDraft, observeSupportTurn } from "./support-metrics";
import type { TurnMetrics } from "./trial-metrics";

const lookup = z.object({ kind: z.string() });
async function runTrial(
  pool: Pool,
  item: (typeof scoredLiveCases)[number],
  decide: Decide,
  trial: number,
): Promise<Trial> {
  const sessionId = crypto.randomUUID(),
    owner = crypto.randomUUID().replaceAll("-", "").repeat(2);
  await createSession(pool, sessionId, owner);
  const fixture = supportFixture(item, sessionId);
  const measured: TurnMetrics[] = [];
  const drafts: string[] = [];
  const replies: string[] = [],
    traces: LiveTrialTrace[] = [],
    turns: ReturnType<typeof inspectTurn>[] = [];
  const started = performance.now();
  let completed = true;
  for (const [index, text] of item.turns.entries()) {
    const observed = observeSupportTurn(decide, fixture);
    const agent = supportRuntime(observed.decide, observed.execute);
    const receipt = await admit(pool, owner, {
      sessionId,
      requestId: crypto.randomUUID(),
      lane: "next-turn",
      text,
    });
    if ("error" in receipt) throw Error(receipt.error);
    while (await runStep(pool, agent)) continue;
    const row = await pool.query("select state from agent_turns where id=$1", [receipt.turnId]);
    const state = runSchema.parse(z.object({ state: z.unknown() }).parse(row.rows[0]).state);
    const trace = inspectTurn(state);
    turns.push(trace);
    const terminals = (await events(pool, owner, sessionId, 0))?.filter(
      (e) => e.turnId === receipt.turnId && (e.kind === "completed" || e.kind === "failed"),
    ) ?? [];
    const event = terminals.find((e) => e.kind === "completed");
    const terminal = terminals.length > 1 ? "multiple" : event ? "completed" : terminals.length ? "failed" : "missing";
    measured.push(observed.measure(state, item, index, replies.at(-1), terminal, event?.text));
    const draft = finalDraft(state);
    if (draft !== undefined) drafts.push(draft);
    if (!event) {
      completed = false;
      break;
    }
    const history = state.history.slice(0, state.turnStart);
    const operation = state.journal
      .flatMap((batch) => batch.operations)
      .reverse()
      .find((entry) => entry.call.name === "lookup_order" && entry.result !== undefined);
    traces.push({
      traceId: receipt.turnId,
      traceUrl: "",
      lookupResult: operation?.result ? lookup.safeParse(JSON.parse(operation.result)).data : undefined,
      priorCustomerSentence: history.filter((message) => message.role === "user").at(-1)?.content,
      priorAssistantSentence: history
        .filter((message) => message.role === "assistant" && !message.toolCalls.length)
        .at(-1)?.content,
    });
    replies.push(event.text);
  }
  const draftTraces = traces.map((trace, index) => ({
    ...trace,
    priorAssistantSentence: drafts[index - 1],
  }));
  return {
    key: [item.id, item.variant ?? "default", trial].join("/"),
    completed: completed && item.grade(replies, traces),
    metrics: {
      draftPassed: drafts.length === item.turns.length ? item.grade(drafts, draftTraces) : null,
      turns: measured,
    },
    duplicateActions: turns.reduce((sum, row) => sum + row.duplicateActions, 0),
    latencyMs: performance.now() - started,
    tokens: sumKnown(turns.map((row) => row.tokens)),
    costUsd: sumKnown(turns.map((row) => row.costUsd)),
  };
}

// An isolated queue ensures a fixture worker can never claim another profile's jobs.
export async function runSuite(admin: Pool, decide: Decide, trials = 1) {
  const schema = "support_" + crypto.randomUUID().replaceAll("-", "");
  const pool = new Pool({ ...admin.options, options: "-c search_path=" + schema });
  await admin.query("create schema " + schema);
  try {
    const selected = await pool.query("select current_schema() as name");
    if (selected.rows[0]?.name !== schema) throw Error("Evaluation schema isolation failed");
    for (const file of [
      "20261227000000_agent",
      "20261227000050_agent_budget",
      "20261227000100_agent_children",
    ]) {
      await pool.query(await readFile("supabase/migrations/" + file + ".sql", "utf8"));
    }
    const rows: Trial[] = [];
    for (const item of scoredLiveCases)
      for (let trial = 1; trial <= trials; trial++) rows.push(await runTrial(pool, item, decide, trial));
    return rows;
  } finally {
    await pool.end();
    await admin.query("drop schema " + schema + " cascade");
  }
}
