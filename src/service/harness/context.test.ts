import { expect, it } from "vitest";
import { context } from "./context";
import { runSchema } from "./state";

it("pins the active request and steering before older tool exchanges, preserving pairs", () => {
  const state = runSchema.parse({
    history: [
      { role: "user", content: "Compare A and B" },
      { role: "assistant", content: "", toolCalls: [{ name: "read", id: "a", arguments: "{}" }] },
      { role: "tool", toolCallId: "a", content: "evidence ".repeat(700) },
      { role: "user", content: "Use C instead" },
      { role: "assistant", content: "", toolCalls: [{ name: "read", id: "c", arguments: "{}" }] },
      { role: "tool", toolCallId: "c", content: "C#1" },
    ],
  });
  const scope = { tools: [], instructions: "Use facts." };
  expect(context(state, scope, 250)?.messages.slice(1)).toEqual([state.history[0], ...state.history.slice(3)]);
  expect(context(state, scope, 1)).toBeUndefined();
});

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
  expect(context(state, { tools: [], instructions: "Use sources" })?.messages.slice(1)).toEqual([
    ...state.history.slice(0, 3), ...state.history.slice(5),
  ]);
});
