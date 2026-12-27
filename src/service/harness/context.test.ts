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
