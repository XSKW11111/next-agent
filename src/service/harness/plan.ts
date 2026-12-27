import { persistable } from "./persistence";
import { z } from "zod";
import type { ModelTool } from "./contracts";
import { assignment, planSchema, type RunState } from "./state";

const proposal = z.strictObject({
  goal: planSchema.shape.goal,
  stages: z.array(assignment).min(1),
});
const create = proposal.extend({ action: z.literal("create") });
const revision = z.int().positive();
const revise = proposal.extend({ action: z.literal("revise"), revision });
const resolve = z.strictObject({
  action: z.literal("complete"),
  revision,
  stageId: assignment.shape.id,
  evidence: z.array(z.string().min(1)).min(1),
});
const partial = resolve.extend({
  action: z.literal("partial"),
  gap: z.string().trim().min(1),
  evidence: z.array(z.string().min(1)),
});
const action = z.discriminatedUnion("action", [create, revise, resolve, partial]);

export function planTool(state: RunState): ModelTool {
  const plan = state.plan;
  const guidance =
    "Use only stage IDs in dependsOn, never tool call IDs. Use call IDs in evidence. One action per decision. ";
  if (!plan) {
    return {
      name: "update_plan",
      description: guidance + "Create the plan without a revision.",
      parameters: z.toJSONSchema(create),
    };
  }
  const base = { revision: z.literal(plan.revision) };
  const replacement = revise.extend(base);
  // Some tool transports only expose top-level properties to the model.
  // Keep the action-specific constraints for validators that support unions.
  const fields = z.strictObject({
    action: z.enum(["complete", "partial", "revise"]),
    ...base,
    stageId: resolve.shape.stageId.optional(),
    evidence: partial.shape.evidence.optional(),
    gap: partial.shape.gap.optional(),
    ...proposal.partial().shape,
  });
  const parameters =
    state.goalVersion !== plan.goalVersion
      ? z.toJSONSchema(replacement)
      : {
          ...z.toJSONSchema(fields),
          ...z.toJSONSchema(z.union([resolve.extend(base), partial.extend(base), replacement])),
        };
  return {
    name: "update_plan",
    description:
      guidance +
      `Pass revision ${plan.revision} unchanged. The server increments it after acceptance. ` +
      "Cite tool call IDs from eligible evidence. For partial work describe the gap.",
    parameters,
  };
}

function validStages(stages: z.infer<typeof proposal>["stages"]) {
  const remaining = new Map(stages.map((stage) => [stage.id, stage.dependsOn]));
  if (remaining.size !== stages.length) return false;
  const done = new Set<string>();
  while (remaining.size) {
    const next = Array.from(remaining).find(([, dependencies]) => dependencies.every((id) => done.has(id)));
    if (!next) return false;
    remaining.delete(next[0]);
    done.add(next[0]);
  }
  return true;
}

export function citedRecords(state: RunState) {
  return new Set(
    state.plan?.stages.flatMap(
      (stage) => stage.citations ?? stage.evidence.flatMap((id) => state.evidence[id] ?? []),
    ),
  );
}

export function readyStages(state: RunState) {
  const plan = state.plan;
  if (!plan || plan.goalVersion !== state.goalVersion) return [];
  return plan.stages.filter(
    (stage) =>
      stage.status === "pending" &&
      stage.dependsOn.every((id) =>
        plan.stages.some((other) => other.id === id && other.status === "completed"),
      ),
  );
}

export function reviewCompletions(state: RunState) {
  const ready = readyStages(state);
  return state.delegations
    .filter((grant) =>
      grant.active && Object.hasOwn(state.evidence, grant.callId) &&
      ready.some((stage) => stage.id === grant.stageId && stage.document === grant.document),
    )
    .map((grant) => ({
      action: "complete",
      revision: state.plan?.revision,
      stageId: grant.stageId,
      evidence: [grant.callId],
    }));
}

function sameAssignment(stage: z.infer<typeof assignment>, candidate: z.infer<typeof assignment>) {
  return (
    candidate.id === stage.id &&
    candidate.document === stage.document &&
    !!candidate.freshReviewer === !!stage.freshReviewer &&
    candidate.description === stage.description &&
    JSON.stringify(stage.criteria) === JSON.stringify(candidate.criteria) &&
    JSON.stringify(stage.dependsOn) === JSON.stringify(candidate.dependsOn)
  );
}

export function applyPlan(state: RunState, raw: unknown) {
  const current = state.plan;
  const reject = (error: string) => ({ error, plan: current ?? null });
  if (!persistable(raw)) return reject("invalid plan arguments");
  const parsed = action.safeParse(raw);
  if (!parsed.success) {
    const failure = reject("invalid plan arguments");
    if (current) return failure;
    return {
      ...failure,
      hint: "No plan exists for this turn. Use only action=create, goal and stages for the latest request. Omit revision entirely.",
    };
  }
  const input = parsed.data;
  if (input.action === "create" && current) return reject("plan already exists");
  if (input.action !== "create" && input.revision !== current?.revision)
    return {
      ...reject("wrong revision"),
      ...(current && {
        correction: "Recheck the current plan and use this saved revision unchanged.",
        expectedArguments: { ...input, revision: current.revision },
      }),
      expectedRevision: current?.revision ?? null,
      receivedRevision: input.revision,
    };
  if (input.action === "create" || input.action === "revise") {
    if (input.stages.length === 1 && input.stages[0]?.dependsOn.length)
      return reject("A single stage has no other stages to depend on. Set dependsOn to [].");
    if (!validStages(input.stages)) return reject("duplicate, unknown or cyclic dependency");
    if (current && current.goalVersion === state.goalVersion && input.goal !== current.goal)
      return reject("goal change requires user authorization");
    if (
      current &&
      current.stages.some(
        (stage) =>
          stage.status !== "pending" && !input.stages.some((candidate) => sameAssignment(stage, candidate)),
      )
    )
      return reject("retain resolved stages and their evidence");
    // A revision can replace a pending stage while retaining its ID and goal.
    // Retire the old grant permanently, including evidence already consumed.
    for (const grant of state.delegations) {
      const prior = current?.stages.find((stage) => stage.id === grant.stageId);
      if (
        !prior ||
        current?.goalVersion !== state.goalVersion ||
        !input.stages.some((candidate) => sameAssignment(prior, candidate))
      ) {
        grant.active = false;
        delete state.evidence[grant.callId];
      }
    }
    state.plan = {
      goal: input.goal,
      revision: (current?.revision ?? 0) + 1,
      goalVersion: state.goalVersion,
      stages: input.stages.map((stage) => {
        const prior = current?.stages.find(
          (previous) => previous.id === stage.id && previous.status !== "pending",
        );
        return prior ?? { ...stage, status: "pending", evidence: [] };
      }),
    };
    if (current) state.revisions++;
  } else {
    const stage = readyStages(state).find((candidate) => candidate.id === input.stageId);
    if (!current || !stage) return reject("stage not ready");
    const eligible = new Set([
      ...Object.keys(state.evidence).filter((id) => {
        const grant = state.delegations.find((entry) => entry.callId === id);
        return !grant || (grant.active && grant.stageId === stage.id && grant.document === stage.document);
      }),
      ...current.stages
        .filter(
          (other) => stage.dependsOn.includes(other.id) && other.evidenceGoalVersion === state.goalVersion,
        )
        .flatMap((other) => other.evidence),
    ]);
    if (input.evidence.some((id) => !eligible.has(id))) {
      return {
        ...reject("invalid stage evidence"),
        stageId: stage.id,
        eligibleEvidence: Object.fromEntries([...eligible].map((id) => [id, state.evidence[id] ?? []])),
      };
    }
    if (input.action === "complete" && stage.document) {
      const granted = state.delegations.filter((grant) => grant.active && grant.stageId === stage.id);
      const matching = input.evidence.some((id) =>
        state.evidence[id]?.includes(stage.document + "#1") &&
        ((!stage.freshReviewer && !granted.length) || granted.some((grant) => grant.callId === id)),
      );
      if (!matching) return reject("missing evidence for " + stage.document);
    }
    stage.status = input.action === "complete" ? "completed" : "partial";
    stage.evidenceGoalVersion = state.goalVersion;
    stage.evidence = [...new Set(input.evidence)];
    if (input.action === "partial") stage.gap = input.gap;
    current.revision++;
  }
  return { accepted: true, plan: state.plan };
}
