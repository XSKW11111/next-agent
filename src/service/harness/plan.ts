import { persistable } from "./persistence";
import { z } from "zod";
import type { ModelTool } from "./contracts";
import { baseAssignment, planSchema, type Plan, type RunState } from "./state";

type Assignment = z.infer<typeof baseAssignment>;
type Stage = Plan["stages"][number];

export type PlanningPolicy = {
  assignment: typeof baseAssignment;
  identifierGuidance: string;
  guidance: string;
  dependencyHint: string;
  matches(stage: Assignment, proposed: Assignment): boolean;
  prepare(state: RunState, stages: Assignment[]): string | undefined;
  grantMatches(grant: RunState["delegations"][number], stage: Stage): boolean;
  completionError(state: RunState, stage: Stage, evidence: string[]): string | undefined;
  scheduling(stages: Assignment[]): string | undefined;
  completions(state: RunState): { action: string; revision?: number; stageId: string; evidence: string[] }[];
};

const revision = z.int().positive();
const resolve = z.strictObject({
  action: z.literal("complete"),
  revision,
  stageId: baseAssignment.shape.id,
  evidence: z.array(z.string().min(1)).min(1),
});
const partial = resolve.extend({
  action: z.literal("partial"),
  gap: z.string().trim().min(1),
  evidence: z.array(z.string().min(1)),
});

function actions(policy?: PlanningPolicy) {
  const editable = policy?.assignment ?? baseAssignment;
  const proposal = z.strictObject({
    goal: planSchema.shape.goal,
    stages: z.array(editable).min(1),
  });
  const create = proposal.extend({ action: z.literal("create") });
  const revise = proposal.extend({ action: z.literal("revise"), revision });
  const saved = planSchema.shape.stages.element.pick({
    status: true, evidence: true, citations: true, evidenceGoalVersion: true, gap: true,
  });
  const copiedStage = saved.partial().extend(editable.shape).strict();
  const copiedRevision = revise.extend({ stages: z.array(copiedStage).min(1) });
  const action = z.discriminatedUnion("action", [create, revise, resolve, partial]);
  return { proposal, create, revise, copiedRevision, action, editable };
}

function planIssue(issue: z.core.$ZodIssue, policy?: PlanningPolicy) {
  const field = z.core.toDotPath(issue.path) || "arguments";
  if (field === "stages" && issue.code === "invalid_type")
    return {
      field,
      message: "Retry update_plan alone. Pass stages as an array of objects. Serialized JSON strings are rejected. No plan change was applied.",
    };
  if (issue.code === "invalid_format" && issue.format === "regex")
    return {
      field,
      message: (policy?.identifierGuidance ?? "") + "Use 1–96 letters (A-Z, a-z), digits, underscores, dots or hyphens. No #.",
    };
  if (issue.code === "unrecognized_keys" && issue.path[0] === "stages")
    return {
      field,
      message: "Omit status, evidence, citations, evidenceGoalVersion and gap. The server retains resolved work. Writable fields are " +
        Object.keys((policy?.assignment ?? baseAssignment).shape).join(", ") + ".",
    };
  if (issue.code === "unrecognized_keys")
    return { field, message: "Remove fields outside the advertised action schema." };
  return { field, message: issue.message };
}

export function planTool(state: RunState, policy?: PlanningPolicy): ModelTool {
  const plan = state.plan;
  const { proposal, create, revise } = actions(policy);
  const guidance =
    (policy?.guidance ?? "") +
    "Use stage IDs in dependsOn and tool call IDs in evidence. One action per decision. ";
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

function validStages(stages: Assignment[]) {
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

export function readyStages<S extends Stage>(state: {
  goalVersion: number;
  plan?: { goalVersion: number; stages: S[] };
}) {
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

export function sameAssignment(stage: Assignment, candidate: Assignment) {
  return (
    candidate.id === stage.id &&
    candidate.description === stage.description &&
    JSON.stringify(stage.criteria) === JSON.stringify(candidate.criteria) &&
    JSON.stringify(stage.dependsOn) === JSON.stringify(candidate.dependsOn)
  );
}

export function applyPlan(state: RunState, raw: unknown, policy?: PlanningPolicy) {
  const { action, editable, copiedRevision } = actions(policy);
  const matches = policy?.matches ?? sameAssignment;
  const current = state.plan;
  const reject = (error: string) => ({ error, plan: current ?? null });
  if (!persistable(raw)) return reject("invalid plan arguments");
  const parsed = action.safeParse(raw);
  if (!parsed.success) {
    const failure = {
      ...reject("invalid plan arguments"),
      issues: parsed.error.issues.slice(0, 8).map((issue) => planIssue(issue, policy)),
    };
    if (current) {
      const copy = copiedRevision.safeParse(raw);
      if (!copy.success) return failure;
      const expectedArguments = {
        ...copy.data,
        revision: current.revision,
        stages: copy.data.stages.map((stage) => editable.strip().parse(stage)),
      };
      return {
        ...failure,
        correction: "Retry update_plan with the editable fields only. Leave saved status and evidence to the server.",
        expectedArguments,
      };
    }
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
      return reject("Plan rejected. Retry update_plan with dependsOn set to [] for a single stage. Prior call IDs are not dependencies." + (policy?.dependencyHint ?? ""));
    if (!validStages(input.stages)) return reject("duplicate, unknown or cyclic dependency");
    const error = policy?.prepare(state, input.stages);
    if (error) return reject(error);
    if (current && current.goalVersion === state.goalVersion && input.goal !== current.goal)
      return reject("goal change requires user authorization");
    if (
      current &&
      current.stages.some(
        (stage) =>
          stage.status !== "pending" && !input.stages.some((candidate) => matches(stage, candidate)),
      )
    )
      return reject("retain resolved stages and their evidence");
    // A revision can replace a pending stage while retaining its ID and goal.
    // Retire the old grant permanently, including evidence already consumed.
    for (const grant of state.delegations) {
      if (grant.independent) continue;
      const prior = current?.stages.find((stage) => stage.id === grant.stageId);
      if (
        !prior ||
        current?.goalVersion !== state.goalVersion ||
        !input.stages.some((candidate) => matches(prior, candidate))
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
        if (!grant) return true;
        if (!grant.active || grant.independent || grant.stageId !== stage.id) return false;
        return policy?.grantMatches(grant, stage) ?? true;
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
    if (input.action === "complete") {
      const error = policy?.completionError(state, stage, input.evidence);
      if (error) return reject(error);
    }
    stage.status = input.action === "complete" ? "completed" : "partial";
    stage.evidenceGoalVersion = state.goalVersion;
    stage.evidence = [...new Set(input.evidence)];
    if (input.action === "partial") stage.gap = input.gap;
    current.revision++;
  }
  if (input.action === "create" || input.action === "revise") {
    const scheduling = policy?.scheduling(input.stages);
    if (scheduling) return { accepted: true, plan: state.plan, scheduling };
  }
  return { accepted: true, plan: state.plan };
}
