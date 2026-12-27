import { expect, it } from "vitest";
import { applyPlan, planTool } from "./plan";
import { runSchema } from "./state";

const requirements = { id: "compare", description: "Compare A", criteria: ["verified A"], dependsOn: [] };
const review = { id: "review", description: "Review B", criteria: ["verified B"], dependsOn: ["compare"] };
const args = { action: "create", goal: "A and B", stages: [requirements, review] };
it("explains how to recover from a previous turn's revision without accepting it", () => {
  const state = runSchema.parse({});
  expect(applyPlan(state, { ...args, revision: "4" })).toMatchObject({
    error: "invalid plan arguments",
    plan: null,
    hint: expect.stringContaining("Omit revision"),
  });
  expect(state.plan).toBeUndefined();
  expect(applyPlan(state, args)).toMatchObject({ accepted: true, plan: { revision: 1 } });
});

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
    applyPlan(state, { action: "complete", revision: 1, stageId: "compare", evidence: ["fake"] }),
  ).toMatchObject({ error: "invalid stage evidence", stageId: "compare", eligibleEvidence: { read: ["A#1"] } });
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

it("advertises the saved base revision when goal and plan versions diverge", () => {
  const state = runSchema.parse({});
  applyPlan(state, args);
  state.goalVersion++;
  const correction = planTool(state);
  expect(correction.parameters).toMatchObject({
    properties: { revision: { const: 1 }, action: { const: "revise" } },
  });
  expect(correction.description).toContain("revision 1");
  expect(applyPlan(state, { ...args, action: "revise", revision: 2 })).toMatchObject({
    error: "wrong revision",
    expectedRevision: 1,
    receivedRevision: 2,
    expectedArguments: { ...args, action: "revise", revision: 1 },
  });
  expect(applyPlan(state, { ...args, action: "revise", revision: 1 })).toMatchObject({
    accepted: true,
    plan: { revision: 2 },
  });
  expect(planTool(state).parameters).toMatchObject({
    type: "object",
    properties: {
      revision: { const: 2 },
      evidence: { type: "array" },
      stages: { type: "array" },
      stageId: { type: "string" },
    },
    anyOf: Array.from({ length: 3 }, () =>
      expect.objectContaining({
        properties: expect.objectContaining({ revision: expect.objectContaining({ const: 2 }) }),
      }),
    ),
  });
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
