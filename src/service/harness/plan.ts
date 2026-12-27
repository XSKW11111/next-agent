import { persistable } from "./persistence";
import { z } from "zod";
import type { ModelTool } from "./contracts";
import { assignment, planSchema, type Plan, type RunState } from "./state";

const proposal = z.strictObject({
  goal: planSchema.shape.goal,
  stages: z.array(assignment).min(1),
});
const create = proposal.extend({ action: z.literal("create") });
const revision = z.int().positive();
const revise = proposal.extend({ action: z.literal("revise"), revision });
// Only project recognized snapshot fields for a retry. The submitted operation
// remains rejected until the model sends a strict revision.
const copiedStage = planSchema.shape.stages.element.partial().extend(assignment.shape).strict();
const copiedRevision = revise.extend({ stages: z.array(copiedStage).min(1) });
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

const identifierGuidance =
  "Use the record letter alone for a document stage ID. Keep section citations out of IDs and dependsOn. ";

function planIssue(issue: z.core.$ZodIssue) {
  const field = z.core.toDotPath(issue.path) || "arguments";
  if (field === "stages" && issue.code === "invalid_type")
    return {
      field,
      message: "Retry update_plan alone. Pass stages as an array of objects. Serialized JSON strings are rejected. No plan change was applied.",
    };
  if (issue.code === "invalid_format" && issue.format === "regex")
    return {
      field,
      message: identifierGuidance + "Use 1–96 letters (A-Z, a-z), digits, underscores, dots or hyphens. No #.",
    };
  if (issue.code === "unrecognized_keys" && issue.path[0] === "stages")
    return {
      field,
      message: "Omit status, evidence, citations, evidenceGoalVersion and gap. The server retains resolved work. Writable fields are " +
        Object.keys(assignment.shape).join(", ") + ".",
    };
  if (issue.code === "unrecognized_keys")
    return { field, message: "Remove fields outside the advertised action schema." };
  return { field, message: issue.message };
}

export function planTool(state: RunState): ModelTool {
  const plan = state.plan;
  const guidance =
    identifierGuidance +
    "For document stages set assignee to parent for your own work or reviewer for delegation. Use stage IDs in dependsOn and tool call IDs in evidence. One action per decision. ";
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

function provesDocument(state: RunState, stage: Plan["stages"][number], id: string) {
  if (!stage.document || !state.evidence[id]?.includes(stage.document + "#1")) return false;
  const grant = state.delegations.find((entry) => entry.callId === id);
  if (grant) return grant.active && grant.stageId === stage.id && grant.document === stage.document;
  return !stage.freshReviewer && stage.assignee !== "reviewer" &&
    !state.delegations.some((entry) => entry.active && entry.stageId === stage.id);
}

export function reviewCompletions(state: RunState) {
  return readyStages(state).flatMap((stage) => {
    const proof = Object.keys(state.evidence).find((id) => provesDocument(state, stage, id));
    return proof
      ? [{ action: "complete", revision: state.plan?.revision, stageId: stage.id, evidence: [proof] }]
      : [];
  });
}

function sameAssignment(stage: z.infer<typeof assignment>, candidate: z.infer<typeof assignment>) {
  return (
    candidate.id === stage.id &&
    candidate.document === stage.document &&
    candidate.assignee === stage.assignee &&
    !!candidate.freshReviewer === !!stage.freshReviewer &&
    candidate.description === stage.description &&
    JSON.stringify(stage.criteria) === JSON.stringify(candidate.criteria) &&
    JSON.stringify(stage.dependsOn) === JSON.stringify(candidate.dependsOn)
  );
}

function requiresReviewer(state: RunState, stage: Plan["stages"][number]) {
  return stage.assignee === "reviewer" || stage.freshReviewer ||
    state.delegations.some((grant) => grant.active && grant.stageId === stage.id);
}

function retainAssignments(state: RunState, stages: z.infer<typeof proposal>["stages"]) {
  const previous = state.plan?.stages ?? [];
  const removed = previous.filter((old) => old.document && !stages.some((stage) => stage.document === old.document));
  const added = stages.filter((stage) => stage.document && !previous.some((old) => old.document === stage.document));
  const unnamed = removed.filter((old) => !added.some((stage) => stage.id === old.id));
  const replacements = added.filter((stage) => !removed.some((old) => old.id === stage.id));
  const single = unnamed.length === 1 && replacements.length === 1;
  if (!single && unnamed.some((old) => requiresReviewer(state, old)) &&
    replacements.some((stage) => stage.assignee !== "reviewer" && !stage.freshReviewer))
    return "Ambiguous replacement. Reuse the replaced stage ID or mark replacement reviews with assignee reviewer.";
  for (const stage of stages) {
    if (!stage.document) continue;
    const retained = previous.find((old) => old.id === stage.id && old.document === stage.document);
    const replacement = single && replacements[0] === stage ? unnamed[0] : removed.find((old) => old.id === stage.id);
    const prior = retained ?? replacement;
    if (!prior) continue;
    if (retained && state.plan?.goalVersion === state.goalVersion && sameAssignment(retained, stage)) continue;
    if (retained && retained.status !== "pending") {
      stage.assignee ??= retained.assignee;
      continue;
    }
    if (requiresReviewer(state, prior)) stage.assignee = "reviewer";
    else stage.assignee ??= prior.assignee;
  }
}

export function applyPlan(state: RunState, raw: unknown) {
  const current = state.plan;
  const reject = (error: string) => ({ error, plan: current ?? null });
  if (!persistable(raw)) return reject("invalid plan arguments");
  const parsed = action.safeParse(raw);
  if (!parsed.success) {
    const failure = {
      ...reject("invalid plan arguments"),
      issues: parsed.error.issues.slice(0, 8).map(planIssue),
    };
    if (current) {
      const copy = copiedRevision.safeParse(raw);
      if (!copy.success) return failure;
      const expectedArguments = {
        ...copy.data,
        revision: current.revision,
        stages: copy.data.stages.map((stage) => assignment.strip().parse(stage)),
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
      return reject("Plan rejected. Retry update_plan with dependsOn set to [] for a single stage. Prior call IDs are not dependencies. Omit freshReviewer when reusing a reviewer.");
    if (!validStages(input.stages)) return reject("duplicate, unknown or cyclic dependency");
    const ambiguity = retainAssignments(state, input.stages);
    if (ambiguity) return reject(ambiguity);
    if (input.stages.some((stage) => stage.assignee === "parent" && stage.freshReviewer))
      return reject("a parent stage cannot require a fresh reviewer");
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
    if (
      input.action === "complete" &&
      stage.document &&
      !input.evidence.some((id) => provesDocument(state, stage, id))
    )
      return reject("missing evidence for " + stage.document);
    stage.status = input.action === "complete" ? "completed" : "partial";
    stage.evidenceGoalVersion = state.goalVersion;
    stage.evidence = [...new Set(input.evidence)];
    if (input.action === "partial") stage.gap = input.gap;
    current.revision++;
  }
  if ((input.action === "create" || input.action === "revise") && input.stages.some((stage) => stage.document)) {
    return {
      accepted: true,
      plan: state.plan,
      scheduling: "This plan change contacted no reviewers. Call run_agent or send_message for unassigned reviews.",
    };
  }
  return { accepted: true, plan: state.plan };
}
