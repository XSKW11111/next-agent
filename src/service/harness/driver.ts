import { budgetFor, persistBudget, limits } from "./budget";
import { persistable } from "./persistence";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { ModelDecision, ModelRequest, Operation } from "./contracts";
import { capabilities, context, drainInputs } from "./context";
import type { Observation, Runtime } from "./extension";
import { applyPlan } from "./plan";
import { reservedCall, runSchema, type RunState } from "./state";
import { claim, publish, transition, type Effect, type Lease } from "./store";

export type { Runtime } from "./extension";

type Batch = RunState["journal"][number];
type Entry = Batch["operations"][number];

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
  if (observation.preview)
    state.pendingPreview = { toolCallId: operation.call.id, data: observation.preview };
  if (observation.evidenceRefs.length && !reservedCall(state, operation.call.id))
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
  if (
    batch.operations.filter((entry) => entry.call.id === call.id).length !== 1 ||
    reservedCall(state, call.id)
  )
    return reject("duplicate tool call ID");
  const scope = await capabilities(db, lease, state, runtime);
  if (!scope.tools.some((tool) => tool.name === call.name)) {
    const explanation = scope.explainUnavailable?.(call);
    if (explanation) return { text: explanation, evidenceRefs: [] };
    const [resolution] = runtime.extension?.planning?.completions?.(state) ?? [];
    if (resolution) {
      return reject(
        "Tool unavailable. Check the returned evidence before dependent work. If satisfactory, call update_plan with " +
          JSON.stringify(resolution),
      );
    }
    return reject("tool not allowed");
  }
  const args = validArguments(call.arguments);
  if (args === undefined || !persistable(args)) return reject("invalid JSON");
  if (call.name === "wait_agent" && batch.operations.length !== 1)
    return reject("wait must be an isolated decision");
  if (call.name === "update_plan") {
    if (batch.operations.length !== 1) return reject("plan change must be an isolated decision");
    operation.attempts++;
    return { text: JSON.stringify(applyPlan(state, args, runtime.extension?.planning)), evidenceRefs: [] };
  }
  const authorized: Operation = {
    call,
    operationId,
    status: operation.status === "started" ? "started" : "pending",
  };
  const receipt = await runtime.extension?.intercept(db, lease, state, authorized);
  if (receipt) operation.attempts++;
  if (receipt && !persistable(receipt)) return reject("invalid receipt");
  return receipt;
}

async function terminal(db: PoolClient, lease: Lease, state: RunState, runtime: Runtime, effect: Effect) {
  const outcome = (await runtime.extension?.finish(db, lease, state, effect)) ?? effect;
  if (effect.kind === "finish" && outcome.kind === "finish" && !state.publication) {
    state.publication = effect.text === outcome.text
      ? { kind: "accepted", reason: "unchanged" }
      : { kind: "corrected", reason: "application" };
  }
  if (outcome.kind === "fail") state.failed = true;
  if (outcome.kind === "finish" || outcome.kind === "fail")
    state.history.push({
      role: "assistant",
      content: outcome.text,
      toolCalls: [],
    });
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
  book: Awaited<ReturnType<typeof budgetFor>>,
  send: (job: External) => void,
): Promise<Effect> {
  const budget = runtime.limits ?? limits;
  state.startedAt ??= book.shared.startedAt;
  state.remainingSpend = book.shared.remainingSpend;
  const batch = state.journal.at(-1);
  if (state.awaitingDispatch && batch && batch.inputSeq !== lease.input_seq) supersede(state, batch);
  if (lease.cursor_seq !== lease.input_seq) {
    await drainInputs(db, lease, state, runtime);
    return again;
  }
  if (
    (runtime.extension?.allowContext && !await runtime.extension.allowContext(db, lease, state)) ||
    book.shared.exhausted ||
    state.error ||
    Date.now() - state.startedAt >= budget.durationMs ||
    (!state.awaitingDispatch && !book.prepaid && !state.delegatedStep && book.shared.steps >= budget.steps)
  ) {
    if (state.awaitingDispatch && batch) supersede(state, batch);
    return terminal(db, lease, state, runtime, stop);
  }
  if (state.awaitingDispatch && batch) {
    // A step is a committed exchange or terminal proposal. Failed provider
    // attempts and stale generations consume retry/time/spend independently.
    if (batch.operations.every((entry) => entry.status === "pending")) {
      if (!state.delegatedStep && book.shared.steps >= budget.steps) {
        supersede(state, batch);
        return terminal(db, lease, state, runtime, stop);
      }
      state.steps++;
    }
    const operation = batch.operations.find((operation) => operation.status !== "done");
    if (!operation) {
      state.awaitingDispatch = false;
      if (
        !batch.message.content.trim() ||
        (state.plan &&
          (state.plan.goalVersion !== state.goalVersion ||
            state.plan.stages.some((stage) => stage.status === "pending")))
      ) {
        const [resolution] = runtime.extension?.planning?.completions?.(state) ?? [];
        state.history.push({
          role: "system",
          content: resolution
            ? "Answer not published. After checking the evidence, call update_plan with " + JSON.stringify(resolution)
            : "Resolve open stages or revise the obsolete plan before publishing.",
        });
        return again;
      }
      return terminal(db, lease, state, runtime, { kind: "finish", text: batch.message.content });
    }
    if (operation.status === "pending") state.toolCount++;
    if (book.shared.tools + (operation.status === "pending" ? 1 : 0) > budget.tools)
      return observe(state, batch, operation, reject("tool budget exhausted"));
    if (operation.attempts >= 2) return observe(state, batch, operation, reject("read recovery failed"));
    if (
      book.shared.revisions >= budget.revisions &&
      operation.call.name === "update_plan" &&
      z.object({ action: z.literal("revise") }).safeParse(validArguments(operation.call.arguments)).success
    )
      return observe(state, batch, operation, reject("revision budget exhausted"));
    const observation = await dispatch(db, lease, state, runtime, batch, operation);
    if (observation) return observe(state, batch, operation, observation);
    operation.status = "started";
    operation.attempts++;
    send({ kind: "read", call: operation.call, operationId: operation.operationId });
    return { kind: "hold" };
  }

  const request = context(state, await capabilities(db, lease, state, runtime), runtime.contextTokens);
  if (!request || (!book.prepaid && state.remainingSpend < book.shared.reservation))
    return terminal(db, lease, state, runtime, stop);
  if (book.prepaid) {
    book.prepaid = false;
    state.delegatedStep = true;
  } else state.remainingSpend -= book.shared.reservation;
  state.reserved = book.shared.reservation;
  const preview = state.pendingPreview;
  const visible = preview && request.messages.some((message) =>
    message.role === "tool" && message.toolCallId === preview.toolCallId);
  send({ kind: "generate", request: visible ? { ...request, previews: [preview] } : request, inputSeq: lease.input_seq, goalVersion: lease.goal_version });
  return { kind: "hold" };
}

async function checkpoint(
  pool: Pool,
  lease: Lease,
  runtime: Runtime,
  apply: (
    db: PoolClient,
    current: Lease,
    state: RunState,
    book: Awaited<ReturnType<typeof budgetFor>>,
  ) => Promise<Effect>,
) {
  return transition(pool, lease, async (db, current) => {
    const state = (runtime.extension?.history?.checkpoint ?? runSchema).parse(current.state);
    const policy = runtime.limits ?? limits;
    const book = await budgetFor(db, current, policy);
    state.remainingSpend = book.shared.remainingSpend;
    current.state = state;
    const prior = {
      steps: state.steps,
      tools: state.toolCount,
      retries: state.retries,
      revisions: state.revisions,
    };
    const effect = await apply(db, current, state, book);
    if (state.steps > prior.steps && state.delegatedStep) state.delegatedStep = false;
    else book.shared.steps += state.steps - prior.steps;
    book.shared.tools += state.toolCount - prior.tools;
    book.shared.retries += state.retries - prior.retries;
    book.shared.revisions += state.revisions - prior.revisions;
    // A late refund cannot reopen a family that already exceeded its spend.
    if (state.error === "spend exceeded") book.shared.exhausted = true;
    book.shared.remainingSpend = book.shared.exhausted ? 0 : state.remainingSpend;
    await persistBudget(db, current.id, book, state);
    return effect;
  });
}

const leaseHealth = z.object({ renew: z.boolean() }).optional();

async function perform(pool: Pool, lease: Lease, runtime: Runtime, job: External, deadline: number) {
  const started = Date.now();
  const cancellation = new AbortController();
  const signal = AbortSignal.any([AbortSignal.timeout(Math.max(0, deadline - started)), cancellation.signal]);
  // An abort is advisory. The commit still compares versions if a provider
  // ignores cancellation or an update races the final poll.
  let waiting = false;
  const timer = setInterval(async () => {
    if (waiting || signal.aborted) return;
    waiting = true;
    try {
      const active = await pool.query(
        `select lease_until < clock_timestamp()+interval '30 seconds' as renew
         from agent_turns where id=$1 and epoch=$2 and status='running' and input_seq=$3 and lease_until>clock_timestamp()`,
        [lease.id, lease.epoch, lease.input_seq],
      );
      const health = leaseHealth.parse(active.rows[0]);
      if (!health) cancellation.abort();
      // A slower provider can outlive one lease. Never revive a stale owner
      // or delay recovery once the original process stops polling.
      if (health?.renew && !signal.aborted) {
        const renewed = await pool.query(
          `update agent_turns set lease_until=clock_timestamp()+interval '60 seconds'
           where id=$1 and epoch=$2 and status='running' and input_seq=$3
             and lease_until>clock_timestamp() and version=$4`,
          [lease.id, lease.epoch, lease.input_seq, lease.version],
        );
        if (!renewed.rowCount) cancellation.abort();
      }
    } catch {
      cancellation.abort();
    } finally {
      waiting = false;
    }
  }, 150);
  let decision: ModelDecision | undefined;
  let observation: Observation | undefined;
  try {
    if (job.kind === "generate") {
      const output = await runtime.decide({ ...job.request, signal });
      if (!persistable(output)) throw Error("Invalid provider output");
      decision = output;
    } else {
      const result = await runtime.read({ call: job.call, operationId: job.operationId, lease, signal });
      if (!persistable(result)) throw Error("Invalid observation");
      observation = result;
    }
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
  await checkpoint(pool, lease, runtime, async (db, current, state, book) => {
    if (job.kind === "generate") {
      if (decision) {
        state.pendingPreview = undefined;
        saveDecision(state, current, job.inputSeq, job.goalVersion, decision, Date.now() - started);
        if (!state.journal.at(-1)?.superseded && decision.message.toolCalls.length) {
          await publish(db, current.session_id, current.id, "progress", "Reviewing evidence");
        }
      } else {
        if (job.inputSeq !== current.input_seq) return again;
        state.retries++;
        if (book.shared.retries + 1 > (runtime.limits ?? limits).retries)
          state.error = "provider unavailable";
      }
      return again;
    }
    const batch = state.journal.at(-1);
    const operation = batch?.operations.find((operation) => operation.operationId === job.operationId);
    if (!batch || !operation || operation.status !== "started") throw Error("Read intent lost");
    if (!observation) {
      state.retries++;
      if (
        book.shared.retries + 1 <= (runtime.limits ?? limits).retries &&
        current.input_seq === batch.inputSeq
      )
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
  let deadline = 0;
  const committed = await checkpoint(pool, lease, runtime, async (db, current, state, book) => {
    return prepare(db, current, state, runtime, book, (next) => {
      job = next;
      deadline = book.shared.startedAt + (runtime.limits ?? limits).durationMs;
    });
  });
  if (committed && job) await perform(pool, { ...lease, version: lease.version + 1 }, runtime, job, deadline);
  return true;
}
