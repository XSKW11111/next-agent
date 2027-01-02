import { expect, it } from "vitest";
import { applyPlan, planTool } from "./plan";
import { runSchema } from "./state";

const requirements = { id: "compare", description: "Compare A", criteria: ["verified A"], dependsOn: [] };
const review = { id: "review", description: "Review B", criteria: ["verified B"], dependsOn: ["compare"] };
const args = { action: "create", goal: "A and B", stages: [requirements, review] };
it("distinguishes stage identifiers from citations and reports each invalid field without changing the plan", () => {
  const state = runSchema.parse({});
  const stages = [
    { ...requirements, id: "A#1", document: "A", assignee: "parent" },
    { ...review, id: "B#2", document: "B", assignee: "reviewer", dependsOn: ["A#1"] },
  ];
  const rule = expect.stringContaining("Use the record letter");
  expect(applyPlan(state, { ...args, stages })).toMatchObject({
    error: "invalid plan arguments",
    plan: null,
    issues: [
      { field: "stages[0].id", message: rule },
      { field: "stages[1].id", message: rule },
      { field: "stages[1].dependsOn[0]", message: rule },
    ],
  });
  expect(state.plan).toBeUndefined();
  expect(planTool(state).description).toContain("Use the record letter");
  const corrected = stages.map((stage) => ({ ...stage, id: stage.document, dependsOn: [] }));
  expect(applyPlan(state, { ...args, stages: corrected })).toHaveProperty("accepted", true);
  expect(applyPlan(state, { ...args, action: "revise", revision: 1, stages })).toMatchObject({
    issues: expect.arrayContaining([{ field: "stages[0].id", message: rule }]),
  });
  expect(applyPlan(state, { action: "complete", revision: 1, stageId: "A#1", evidence: ["read"] })).toMatchObject({
    issues: [{ field: "stageId", message: rule }],
  });
  expect(state.plan).toMatchObject({ revision: 1, stages: [{ id: "A" }, { id: "B" }] });
});

it("requires a scoped stage's own record even when dependencies have valid evidence", () => {
  const state = runSchema.parse({ evidence: { first: ["A#1"], unrelated: ["C#1"], second: ["B#1"] } });
  expect(applyPlan(state, {
    ...args, stages: [{ ...requirements, document: "A" }, { ...review, document: "B" }],
  })).toHaveProperty("accepted");
  expect(applyPlan(state, {
    action: "complete", revision: 1, stageId: "compare", evidence: ["first"],
  })).toHaveProperty("accepted");
  const complete = (evidence: string[]) =>
    applyPlan(state, { action: "complete", revision: 2, stageId: "review", evidence });
  expect(complete(["first"])).toHaveProperty("error", "missing evidence for B");
  expect(complete(["unrelated"])).toHaveProperty("error", "missing evidence for B");
  expect(complete(["first", "second"])).toHaveProperty("accepted", true);
});

it("keeps unchanged reviewer grants through a revision that only adds another stage", () => {
  const state = runSchema.parse({});
  const first = { ...requirements, document: "A" };
  expect(applyPlan(state, { ...args, stages: [first] })).toHaveProperty("accepted");
  state.delegations.push({
    requestId: crypto.randomUUID(), stageId: first.id, document: "A", callId: "grant", active: true,
  });
  state.evidence.grant = ["A#1"];
  expect(applyPlan(state, {
    ...args, action: "revise", revision: 1, stages: [first, review],
  })).toHaveProperty("accepted");
  expect(state.delegations[0]?.active).toBe(true);
  expect(state.evidence.grant).toEqual(["A#1"]);
});

it("requires an unambiguous assignment when dropping a parent record and replacing a delegated one", () => {
  const state = runSchema.parse({});
  const stages = [
    { ...requirements, document: "A", assignee: "parent" },
    { ...review, document: "B", assignee: "reviewer", dependsOn: [] },
  ];
  expect(applyPlan(state, { ...args, stages })).toHaveProperty("accepted", true);
  state.goalVersion++;
  const proposal = { action: "revise", revision: 1, goal: "Review C" };
  const replacement = { ...requirements, id: "new", document: "C", description: "Review C", assignee: "parent" };
  expect(applyPlan(state, { ...proposal, stages: [replacement] })).toMatchObject({
    error: expect.stringContaining("reviewer"), plan: { revision: 1 },
  });
  const named = structuredClone(state);
  expect(applyPlan(named, { ...proposal, stages: [{ ...replacement, id: "review" }] })).toMatchObject({
    accepted: true, plan: { stages: [{ document: "C", assignee: "reviewer" }] },
  });
  expect(applyPlan(state, { ...proposal, stages: [{ ...replacement, assignee: "reviewer" }] })).toMatchObject({
    accepted: true, plan: { stages: [{ document: "C", assignee: "reviewer" }] },
  });
});
