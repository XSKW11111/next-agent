import { expect, test } from "vitest";
import { appendEvents, transcript } from "./chat-events";

test("replayed progress collapses when a final message arrives while a follow-up stays queued", () => {
  const first = appendEvents([], {
    events: [
      { seq: 1, turnId: "a", kind: "input", text: "compare" },
      { seq: 2, turnId: "a", kind: "progress", text: "reading" },
      { seq: 3, turnId: "b", kind: "input", text: "summarize" },
    ],
  });
  expect(transcript(first).active).toBe("a");
  const done = appendEvents(first, {
    events: [
      { seq: 3, turnId: "b", kind: "input", text: "summarize" },
      { seq: 4, turnId: "a", kind: "completed", text: "answer" },
    ],
  });
  const view = transcript(done);
  expect(view.active).toBe("b");
  expect(view.messages.map((message) => message.parts)).toEqual([
    [{ type: "text", text: "compare" }],
    [{ type: "text", text: "summarize" }],
    [{ type: "text", text: "answer" }],
  ]);
});

test("a cursor gap requires another replay", () => {
  expect(() => appendEvents([], { events: [{ seq: 2, turnId: "b", kind: "input", text: "later" }] })).toThrow(
    "gap",
  );
});
