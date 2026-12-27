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

it("explains stringified stages without accepting or reflecting malformed JSON", () => {
  const state = runSchema.parse({});
  const invalid = JSON.stringify(args.stages) + "}";
  const result = applyPlan(state, { ...args, stages: invalid });
  expect(result).toMatchObject({
    error: "invalid plan arguments",
    issues: [{ field: "stages", message: expect.stringContaining("array of objects") }],
  });
  expect(result).not.toHaveProperty("expectedArguments");
  expect(JSON.stringify(result)).not.toContain("Compare A");
  expect(state.plan).toBeUndefined();
});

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

it("identifies other schema errors without reflecting untrusted extra keys", () => {
  const state = runSchema.parse({});
  const result = applyPlan(state, { ...args, stages: [{ ...requirements, criteria: [] }], "ignored input": 1 });
  expect(result).toMatchObject({
    issues: [
      { field: "stages[0].criteria", message: expect.any(String) },
      { field: "arguments", message: expect.any(String) },
    ],
  });
  expect(JSON.stringify(result)).not.toContain("ignored input");
});

it("offers only the writable revision fields when a model copies server-owned stage state", () => {
  const state = runSchema.parse({ evidence: { source: ["A#1"] } });
  expect(applyPlan(state, args)).toHaveProperty("accepted", true);
  expect(applyPlan(state, {
    action: "complete", revision: 1, stageId: "compare", evidence: ["source"],
  })).toHaveProperty("accepted", true);
  state.goalVersion++;
  const replacement = { ...review, description: "Review a replacement" };
  const candidate = {
    action: "revise", revision: 2, goal: "New comparison", stages: [requirements, replacement],
  };
  const before = structuredClone(state);
  const result = applyPlan(state, {
    ...candidate,
    stages: [
      { ...requirements, evidence: ["spoofed"], status: "completed", citations: ["A#1"], evidenceGoalVersion: 1 },
      { ...replacement, status: "pending" },
    ],
  });
  expect(result).toMatchObject({
    error: "invalid plan arguments",
    issues: [
      { field: "stages[0]", message: expect.stringContaining("status") },
      { field: "stages[1]", message: expect.stringContaining("status") },
    ],
    expectedArguments: candidate,
  });
  expect(JSON.stringify(result)).not.toContain("spoofed");
  const extra = applyPlan(state, { ...candidate, stages: [requirements, { ...replacement, "unsafe key": 1 }] });
  expect(extra).not.toHaveProperty("expectedArguments");
  expect(JSON.stringify(extra)).not.toContain("unsafe key");
  expect(state).toEqual(before);
  expect(applyPlan(state, candidate)).toMatchObject({
    accepted: true, plan: { revision: 3, stages: [{ evidence: ["source"] }, { evidence: [] }] },
  });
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
