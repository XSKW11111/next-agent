import { expect, it } from "vitest";
import { runSchema } from "../harness/state";
import { inspectTurn, compareTrials } from "./inspect-turn";

const call = { name: "lookup_order", arguments: '{"email":"private@example.com"}' };
const decision = {
  message: {
    role: "assistant",
    content: "private draft",
    toolCalls: [
      { ...call, id: "first" },
      { ...call, id: "second" },
    ],
  },
  operations: ["first", "second"].map((id) => ({
    call: { ...call, id },
    operationId: crypto.randomUUID(),
    status: "done",
    result: '{"secret":"abc"}',
    attempts: 1,
  })),
  inputSeq: 1,
  goalVersion: 1,
  superseded: false,
  elapsedMs: 27,
  usage: { prompt_tokens: 21, completion_tokens: 4, cost: 0.01 },
};
it("projects paired actions and retries without exposing arguments, results or drafts", () => {
  const trace = inspectTurn(runSchema.parse({ journal: [decision] }));
  expect(trace).toMatchObject({
    duplicateActions: 1,
    tokens: 25,
    costUsd: 0.01,
    decisions: [
      {
        elapsedMs: 27,
        actions: [
          { name: "lookup_order", paired: true },
          { name: "lookup_order", paired: true },
        ],
      },
    ],
  });
  expect(JSON.stringify(trace)).not.toMatch(/private|secret/);
  expect(
    inspectTurn(runSchema.parse({ journal: [decision, { ...decision, usage: undefined }] })),
  ).toMatchObject({ tokens: null, costUsd: null });
});
it("requires the same case and trial keys and reports known denominators", () => {
  const a = {
    key: "found/1",
    completed: true,
    duplicateActions: 1,
    latencyMs: 50,
    tokens: null,
    costUsd: null,
  };
  const b = { key: "miss/1", completed: false, duplicateActions: 0, latencyMs: 30, tokens: 20, costUsd: 0 };
  expect(compareTrials([a, b], [b, a]).candidate).toMatchObject({
    trials: 2,
    completed: 1,
    duplicateActions: 1,
    latencyMs: { total: 80, known: 2 },
    tokens: { total: 20, known: 1 },
    costUsd: { total: 0, known: 1 },
  });
  expect(() => compareTrials([a], [b])).toThrow();
  expect(() => compareTrials([a, a], [a, a])).toThrow();
});
it("hides invented tool names and excludes interrupted billing totals", () => {
  const call = { name: "do_not_print_me", arguments: "{}", id: "x" };
  const trace = inspectTurn(
    runSchema.parse({
      retries: 1,
      journal: [
        {
          ...decision,
          message: { ...decision.message, toolCalls: [call] },
          operations: [{ ...decision.operations[0], call }],
        },
      ],
    }),
  );
  expect(JSON.stringify(trace)).not.toContain(call.name);
  expect(trace).toMatchObject({ costUsd: null, tokens: null });
});
it("counts repeated read dispatches but excludes rejected duplicate IDs", () => {
  const rejected = decision.operations.map((row) => ({
    ...row,
    attempts: 0,
    call: { ...row.call, id: "bad" },
    result: '{"error":"duplicate tool call ID"}',
  }));
  const failed = {
    ...decision,
    message: { ...decision.message, toolCalls: rejected.map((row) => row.call) },
    operations: rejected,
  };
  expect(inspectTurn(runSchema.parse({ journal: [failed] })).duplicateActions).toBe(0);
  const retried = { ...decision, operations: decision.operations.map((row) => ({ ...row, attempts: 2 })) };
  expect(inspectTurn(runSchema.parse({ journal: [retried] })).duplicateActions).toBe(3);
});

it("hides arbitrary publication details and keeps unobserved publication unknown", () => {
  const trace = inspectTurn(runSchema.parse({ publication: { kind: "fallback", reason: "secret" } }));
  expect(trace).toMatchObject({ publication: { kind: "fallback", reason: "unknown" } });
  expect(JSON.stringify(trace)).not.toContain("secret");
  expect(inspectTurn(runSchema.parse({})).publication).toBeNull();
});

it("does not reward unobserved model or context checks in a legacy trial", () => {
  const legacy = [{ key: "order/1", completed: true, duplicateActions: 0, latencyMs: 30, tokens: 2, costUsd: 0 }];
  expect(compareTrials(legacy, legacy).baseline.metrics).toMatchObject({
    measuredTrials: 0,
    model: { draftGrade: { passed: 0, known: 0 } },
    context: { priorExchange: { passed: 0, known: 0 } },
  });
});
