import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { ModelDecision, ModelRequest, Operation } from "./contracts";
import { capabilities, context, drainInputs } from "./context";
import type { Observation, Runtime } from "./extension";
import { applyPlan } from "./plan";
import { runSchema, type RunState } from "./state";
import { claim, publish, transition, type Effect, type Lease } from "./store";

export type { Runtime } from "./extension";

type Batch = RunState["journal"][number];
type Entry = Batch["operations"][number];

const limits = { steps: 64, tools: 96, revisions: 8, retries: 3, durationMs: 900000, spend: 5, reservation: 0.25 };
const again = { kind: "yield" } as const;
const skipped = JSON.stringify({ error: "superseded by new input" });
const stop = { kind: "fail", text: "I couldn't complete this task within the available resources." } as const;

function complete(operation: Entry, result: string) {
  operation.result = result;
  operation.status = "done";
}

function pair(state: RunState, batch: Batch) {
  state.history.push(batch.message);
  for (const operation of batch.operations) {
    if (operation.result === undefined) throw Error("Incomplete exchange");
    state.history.push({ role: "tool", toolCallId: operation.call.id, content: operation.result });
  }
  state.awaitingDispatch = false;
}

function supersede(state: RunState, batch: Batch) {
  batch.superseded = true;
  const partial = batch.operations.some((operation) => operation.status === "done");
  for (const operation of batch.operations) {
    if (operation.status !== "done") complete(operation, skipped);
  }
  if (partial) pair(state, batch);
  state.awaitingDispatch = false;
}

function observe(state: RunState, batch: Batch, operation: Entry, observation: Observation): Effect {
  complete(operation, observation.text);
  if (observation.evidenceRefs.length && !["__proto__", "constructor", "prototype"].includes(operation.call.id))
    state.evidence[operation.call.id] = observation.evidenceRefs;
  if (batch.operations.every((operation) => operation.status === "done")) pair(state, batch);
  if (observation.parkFor) return { kind: "park", requestId: observation.parkFor };
  return again;
}

function validArguments(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function reject(reason: string): Observation {
  return { text: JSON.stringify({ error: reason }), evidenceRefs: [] };
}

async function dispatch(
  db: PoolClient,
  lease: Lease,
  state: RunState,
  runtime: Runtime,
  batch: Batch,
  operation: Entry,
) {
  const { call, operationId } = operation;
  const scope = await capabilities(db, lease, state, runtime);
  if (!scope.tools.some((tool) => tool.name === call.name)) return reject("tool not allowed");
  const args = validArguments(call.arguments);
  if (args === undefined) return reject("invalid JSON");
  if (call.name === "update_plan") {
    if (batch.operations.length !== 1) return reject("plan change must be an isolated decision");
    if (
      state.revisions >= (runtime.limits ?? limits).revisions &&
      z.object({ action: z.literal("revise") }).safeParse(args).success
    )
      return reject("revision budget exhausted");
    return { text: JSON.stringify(applyPlan(state, args)), evidenceRefs: [] };
  }
  const authorized: Operation = {
    call,
    operationId,
    status: operation.status === "started" ? "started" : "pending",
  };
  return runtime.extension?.intercept(db, lease, state, authorized);
}

async function terminal(db: PoolClient, lease: Lease, state: RunState, runtime: Runtime, effect: Effect) {
  const outcome = (await runtime.extension?.finish(db, lease, state, effect)) ?? effect;
  if (outcome.kind === "finish") state.history.push({ role: "assistant", content: outcome.text, toolCalls: [] });
  return outcome;
}

function saveDecision(
  state: RunState,
  lease: Lease,
  inputSeq: number,
  goalVersion: number,
  decision: ModelDecision,
  elapsedMs: number,
) {
  const batch: Batch = {
    ...decision,
    elapsedMs,
    inputSeq,
    goalVersion,
    superseded: false,
    operations: decision.message.toolCalls.map((call) => ({
      operationId: crypto.randomUUID(),
      call,
      status: "pending",
      attempts: 0,
    })),
  };
  state.journal.push(batch);
  state.awaitingDispatch = true;
  if (inputSeq !== lease.input_seq || goalVersion !== lease.goal_version) supersede(state, batch);
  if (state.remainingSpend !== undefined && decision.usage?.cost !== undefined) {
    const available = state.remainingSpend + state.reserved - decision.usage.cost;
    state.remainingSpend = Math.max(0, available);
    if (available < 0) state.error = "spend exceeded";
  }
  state.reserved = 0;
}

type External =
  | { kind: "generate"; request: ModelRequest; inputSeq: number; goalVersion: number }
  | { kind: "read"; operationId: string; call: Operation["call"] };

async function prepare(
  db: PoolClient,
  lease: Lease,
  state: RunState,
  runtime: Runtime,
  send: (job: External) => void,
): Promise<Effect> {
  const budget = runtime.limits ?? limits;
  state.startedAt ??= Date.now();
  state.remainingSpend ??= budget.spend;
  const batch = state.journal.at(-1);
  if (state.awaitingDispatch && batch && batch.inputSeq !== lease.input_seq) supersede(state, batch);
  if (lease.cursor_seq !== lease.input_seq) {
    await drainInputs(db, lease, state, runtime);
    return again;
  }
  if (
    state.error ||
    Date.now() - state.startedAt >= budget.durationMs ||
    (!state.awaitingDispatch && state.steps >= budget.steps)
  ) {
    if (state.awaitingDispatch && batch) supersede(state, batch);
    return terminal(db, lease, state, runtime, stop);
  }
  if (state.awaitingDispatch && batch) {
    // A step is a committed exchange or terminal proposal. Failed provider
    // attempts and stale generations consume retry/time/spend independently.
    if (batch.operations.every((entry) => entry.status === "pending")) state.steps++;
    const operation = batch.operations.find((operation) => operation.status !== "done");
    if (!operation) {
      state.awaitingDispatch = false;
      if (
        !batch.message.content.trim() ||
        (state.plan &&
          (state.plan.goalVersion !== state.goalVersion ||
            state.plan.stages.some((stage) => stage.status === "pending")))
      ) {
        state.history.push({
          role: "system",
          content: "Resolve open stages or revise the obsolete plan before publishing.",
        });
        return again;
      }
      return terminal(db, lease, state, runtime, { kind: "finish", text: batch.message.content });
    }
    if (operation.status === "pending") state.toolCount++;
    if (state.toolCount > budget.tools) return observe(state, batch, operation, reject("tool budget exhausted"));
    if (operation.attempts >= 2) return observe(state, batch, operation, reject("read recovery failed"));
    const observation = await dispatch(db, lease, state, runtime, batch, operation);
    if (observation) return observe(state, batch, operation, observation);
    operation.status = "started";
    operation.attempts++;
    send({ kind: "read", call: operation.call, operationId: operation.operationId });
    return { kind: "hold" };
  }

  const request = context(state, await capabilities(db, lease, state, runtime), runtime.contextTokens);
  if (!request || state.remainingSpend < budget.reservation) return terminal(db, lease, state, runtime, stop);
  state.remainingSpend -= budget.reservation;
  state.reserved = budget.reservation;
  send({ kind: "generate", request, inputSeq: lease.input_seq, goalVersion: lease.goal_version });
  return { kind: "hold" };
}

async function perform(pool: Pool, lease: Lease, runtime: Runtime, job: External) {
  const started = Date.now();
  const cancellation = new AbortController();
  const signal = AbortSignal.any([AbortSignal.timeout(45000), cancellation.signal]);
  // An abort is advisory. The commit still compares versions if a provider
  // ignores cancellation or an update races the final poll.
  let waiting = false;
  const timer = setInterval(async () => {
    if (waiting || signal.aborted) return;
    waiting = true;
    try {
      const active = await pool.query(
        "select from agent_turns where id=$1 and epoch=$2 and status='running' and input_seq=$3 and lease_until>clock_timestamp()",
        [lease.id, lease.epoch, lease.input_seq],
      );
      if (!active.rowCount) cancellation.abort();
    } catch {
      cancellation.abort();
    } finally {
      waiting = false;
    }
  }, 150);
  let decision: ModelDecision | undefined;
  let observation: Observation | undefined;
  try {
    if (job.kind === "generate") decision = await runtime.decide({ ...job.request, signal });
    else observation = await runtime.read({ call: job.call, operationId: job.operationId, lease, signal });
  } catch (error) {
    console.error({
      event: "agent.external.failed",
      turnId: lease.id,
      dependency: job.kind,
      error: error instanceof Error ? error.name : "unknown",
    });
  } finally {
    clearInterval(timer);
  }
  await transition(pool, lease, async (db, current) => {
    const state = runSchema.parse(current.state);
    current.state = state;
    if (job.kind === "generate") {
      if (decision) {
        saveDecision(state, current, job.inputSeq, job.goalVersion, decision, Date.now() - started);
        if (!state.journal.at(-1)?.superseded && decision.message.toolCalls.length) {
          await publish(db, current.session_id, current.id, "progress", "Reviewing evidence");
        }
      } else {
        state.retries++;
        if (job.inputSeq === current.input_seq && state.retries > (runtime.limits ?? limits).retries)
          state.error = "provider unavailable";
      }
      return again;
    }
    const batch = state.journal.at(-1);
    const operation = batch?.operations.find((operation) => operation.operationId === job.operationId);
    if (!batch || !operation || operation.status !== "started") throw Error("Read intent lost");
    if (!observation) {
      state.retries++;
      if (state.retries <= (runtime.limits ?? limits).retries && current.input_seq === batch.inputSeq)
        return again;
    }
    return observe(state, batch, operation, observation ?? reject("read failed"));
  });
}

// One bounded, resumable transition per session. Release the family lock for
// provider calls, retaining the epoch and new state version for their results.
export async function runStep(pool: Pool, runtime: Runtime): Promise<boolean> {
  await runtime.extension?.sweep?.(pool);
  const lease = await claim(pool);
  if (!lease) return false;
  let job: External | undefined;
  const committed = await transition(pool, lease, async (db, current) => {
    const state = runSchema.parse(current.state);
    current.state = state;
    return prepare(db, current, state, runtime, (next) => {
      job = next;
    });
  });
  if (committed && job) await perform(pool, { ...lease, version: lease.version + 1 }, runtime, job);
  return true;
}
