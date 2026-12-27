import type { z } from "zod";
import { assignment, type Plan, type RunState } from "./state";
import {
  applyPlan as apply, planTool as tool, readyStages, sameAssignment, type PlanningPolicy,
} from "../../harness/plan";

export { citedRecords, readyStages } from "../../harness/plan";

const identifierGuidance =
  "Use the record letter alone for a document stage ID. Keep section citations out of IDs and dependsOn. ";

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

function matches(stage: z.infer<typeof assignment>, candidate: z.infer<typeof assignment>) {
  return sameAssignment(stage, candidate) &&
    candidate.document === stage.document &&
    candidate.assignee === stage.assignee &&
    !!candidate.freshReviewer === !!stage.freshReviewer;
}

function requiresReviewer(state: RunState, stage: Plan["stages"][number]) {
  return stage.assignee === "reviewer" || stage.freshReviewer ||
    state.delegations.some((grant) => grant.active && grant.stageId === stage.id);
}

function retainAssignments(state: RunState, stages: z.infer<typeof assignment>[]) {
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
    if (retained && state.plan?.goalVersion === state.goalVersion && matches(retained, stage)) continue;
    if (retained && retained.status !== "pending") {
      stage.assignee ??= retained.assignee;
      continue;
    }
    if (requiresReviewer(state, prior)) stage.assignee = "reviewer";
    else stage.assignee ??= prior.assignee;
  }
}

export const pilotPlanning: PlanningPolicy = {
  assignment,
  identifierGuidance,
  guidance: identifierGuidance +
    "For document stages set assignee to parent for your own work or reviewer for delegation. ",
  dependencyHint: " Omit freshReviewer when reusing a reviewer.",
  matches,
  prepare(state: RunState, stages: z.infer<typeof assignment>[]) {
    const error = retainAssignments(state, stages);
    if (error) return error;
    if (stages.some((stage) => stage.assignee === "parent" && stage.freshReviewer))
      return "a parent stage cannot require a fresh reviewer";
  },
  grantMatches: (grant: RunState["delegations"][number], stage: Plan["stages"][number]) => grant.document === stage.document,
  completionError(state: RunState, stage: Plan["stages"][number], evidence) {
    if (stage.document && !evidence.some((id) => provesDocument(state, stage, id)))
      return "missing evidence for " + stage.document;
  },
  scheduling(stages: z.infer<typeof assignment>[]) {
    if (stages.some((stage) => stage.document))
      return "This plan change contacted no reviewers. Call run_agent or send_message for unassigned reviews.";
  },
  completions: reviewCompletions,
};

export function applyPlan(state: RunState, raw: unknown) {
  return apply(state, raw, pilotPlanning);
}

export function planTool(state: RunState) {
  return tool(state, pilotPlanning);
}
