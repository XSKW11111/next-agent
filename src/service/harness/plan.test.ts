import { expect, it } from "vitest";
import { applyPlan, planTool } from "./plan";
import { runSchema } from "./state";

const requirements = { id: "compare", description: "Compare A", criteria: ["verified A"], dependsOn: [] };
const review = { id: "review", description: "Review B", criteria: ["verified B"], dependsOn: ["compare"] };
const args = { action: "create", goal: "A and B", stages: [requirements, review] };
it("validates dependencies, revisions, current evidence and retained work", () => {
  const state = runSchema.parse({});
  expect(
    applyPlan(state, { ...args, stages: [{ ...requirements, dependsOn: ["review"] }, review] }),
  ).toHaveProperty("error");
  expect(applyPlan(state, args)).toMatchObject({ accepted: true, plan: { revision: 1 } });
  expect(JSON.stringify(planTool(state).parameters)).not.toContain('"create"');
  expect(applyPlan(state, args)).toHaveProperty("error", "plan already exists");
  expect(
    applyPlan(state, { action: "complete", revision: 1, stageId: "compare", evidence: ["fake"] }),
  ).toHaveProperty("error");
  state.evidence.read = ["A#1"];
  expect(
    applyPlan(state, { action: "complete", revision: 1, stageId: "compare", evidence: ["read"] }),
  ).toHaveProperty("accepted", true);
  state.goalVersion++;
  const revise = {
    action: "revise",
    revision: 2,
    goal: "A and C",
    stages: [requirements, { ...review, description: "Review C" }],
  };
  expect(applyPlan(state, { ...revise, revision: 1 })).toHaveProperty("error");
  expect(applyPlan(state, { ...revise, stages: [review] })).toHaveProperty("error");
  expect(applyPlan(state, revise)).toMatchObject({
    accepted: true,
    plan: { revision: 3, stages: [{ status: "completed", evidence: ["read"] }, { status: "pending" }] },
  });
  state.evidence = {};
  expect(
    applyPlan(state, { action: "complete", revision: 3, stageId: "review", evidence: ["read"] }),
  ).toHaveProperty("error");
  expect(
    applyPlan(state, {
      action: "revise",
      revision: 3,
      goal: "A and C",
      stages: [requirements, { ...review, description: "\u0000" }],
    }),
  ).toHaveProperty("error");
});
