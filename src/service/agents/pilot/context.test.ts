import { expect, it } from "vitest";
import { context } from "../../harness/context";
import { runSchema as core } from "../../harness/state";
import { runSchema } from "./state";
import { pendingResolution, pilotHistory } from "./context";

it("keeps old reads only for saved citations when a new goal reuses a call ID", () => {
  const record = (id: string, document: string) => [
    { role: "assistant", content: "", toolCalls: [{ name: "read_document", id, arguments: JSON.stringify({ document }) }] },
    { role: "tool", toolCallId: id, content: document + "#1" },
  ];
  const state = runSchema.parse({
    history: [
      { role: "user", content: "Compare A and B" },
      ...record("first", "A"),
      ...record("shared", "B"),
      { role: "user", content: "Use C instead" },
      ...record("shared", "C"),
    ],
    goalVersion: 2,
    goalStart: 5,
    evidence: { shared: ["C#1"] },
    plan: {
      goal: "Compare A and C", goalVersion: 2, revision: 4,
      stages: [
        { id: "A", document: "A", description: "Review A", criteria: ["cost"], dependsOn: [],
          status: "completed", evidence: ["first"], evidenceGoalVersion: 1, citations: ["A#1"] },
        { id: "C", document: "C", description: "Review C", criteria: ["cost"], dependsOn: [],
          status: "completed", evidence: ["shared"], evidenceGoalVersion: 2 },
      ],
    },
  });
  expect(context(state, { tools: [], instructions: "Use sources", history: pilotHistory })?.messages.slice(1)).toEqual([
    ...state.history.slice(0, 3), ...state.history.slice(5),
  ]);
});

it("restores legacy review checkpoints only through the pilot schema", () => {
  const grant = { requestId: crypto.randomUUID(), callId: "proof", stageId: "B", active: true };
  const assignment = {
    id: "B", description: "Review B", criteria: ["Cite B"], dependsOn: [],
    status: "completed", evidence: ["proof"], document: "B", assignee: "reviewer", freshReviewer: true,
  };
  const checkpoint = {
    plan: { revision: 2, goalVersion: 1, goal: "Review B", stages: [assignment] },
    previousComparison: true, previousCitations: ["B#1"],
    previousTurnReviews: [{ document: "B", status: "completed", evidenceRefs: ["B#1"] }],
    delegations: [{ ...grant, document: "B" }],
  };
  expect(core.safeParse(checkpoint).success).toBe(false);
  const schema = pilotHistory.checkpoint;
  if (!schema) throw Error("Missing pilot checkpoint schema");
  expect(schema.parse(JSON.parse(JSON.stringify(checkpoint)))).toMatchObject(checkpoint);
  expect(schema.safeParse({ ...checkpoint, delegations: [grant] }).success).toBe(false);
  const plan = { ...checkpoint.plan, stages: [{ ...assignment, assignee: "unknown" }] };
  expect(schema.safeParse({ ...checkpoint, plan }).success).toBe(false);
});

it("keeps calls and results without speculative prose when synthesizing a completed review", () => {
  const call = { id: "read", name: "read_document", arguments: JSON.stringify({ document: "A" }) };
  const state = runSchema.parse({
    history: [
      { role: "user", content: "Read A" },
      { role: "assistant", content: "A is faster", toolCalls: [call] },
      { role: "tool", content: "A §1. 12 days.", toolCallId: call.id },
    ],
    plan: {
      goal: "Review A", goalVersion: 1, revision: 2,
      stages: [{ id: "A", document: "A", description: "Review A", criteria: ["time"],
        dependsOn: [], status: "completed", evidence: [call.id] }],
    },
  });
  const request = context(state, { instructions: "Use sources", tools: [], history: pilotHistory });
  expect(request?.messages.slice(1)).toEqual([
    state.history[0], { role: "assistant", content: "", toolCalls: [call] }, state.history[2],
  ]);
  expect(state.history[1]?.content).toBe("A is faster");
});

it("offers a resolution only for a rejected answer with evidence for every pending review", () => {
  const state = runSchema.parse({
    goalVersion: 2,
    history: [{ role: "user", content: "Compare" }, { role: "system", content: "Answer withheld" }],
    plan: {
      goal: "Compare", goalVersion: 2, revision: 3,
      stages: [{ id: "A", document: "A", description: "Review A", criteria: ["time"],
        dependsOn: [], status: "pending", evidence: [] }],
    },
  });
  expect(pendingResolution(state)).toBeUndefined();
  state.evidence.read = ["A#1"];
  expect(pendingResolution(state)).toEqual({ action: "complete", revision: 3, stageId: "A", evidence: ["read"] });
  state.history.push({ role: "user", content: "Use another review." });
  expect(pendingResolution(state)).toBeUndefined();
});
