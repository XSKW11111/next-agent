import { expect, test } from "vitest";
import { replayBatch, appendEvents, submission, transcript } from "./chat-events";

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

test("ambiguous delivery reuses the original request only for an identical submission", () => {
  const previous = { turnId: "retry", text: "hello", targetTurnId: "first" };
  expect(submission(previous, "hello", "first")).toEqual(previous);
  expect(submission(previous, "hello", "second").turnId).not.toEqual("retry");
  expect(submission(previous, "changed", "first").turnId).not.toEqual("retry");
});

test("replacing a goal has distinct admission identity from clarifying it", () => {
  const correction = submission(undefined, "use C", "active", false);
  const replacement = submission(correction, "use C", "active", true);
  expect(replacement.turnId).not.toEqual(correction.turnId);
  expect(replacement.changeGoal).toBe(true);
  expect(submission(replacement, "use C", "active", true)).toEqual(replacement);
});

test("terminal replay keeps history and clears an unfinished turn", () => {
  const loaded = appendEvents([], { events: [{ kind: "input", seq: 1, turnId: "a", text: "Question" }] });
  const final = replayBatch(loaded, {
    events: [{ kind: "failed", seq: 2, turnId: "a", text: "Session closed." }],
    closed: true,
  });
  expect(final.closed).toBe(true);
  expect(transcript(final.history)).toMatchObject({
    active: undefined,
    messages: [{ role: "user" }, { role: "assistant" }],
  });
});

test("only the pending server event creates controls, even across reconnects and identical user text", () => {
  const card = {
    order: "DEMO-1",
    refundCents: 1200,
    operationId: crypto.randomUUID(),
    turnId: crypto.randomUUID(),
    goalVersion: 1,
    expiresAt: "2030-12-27T10:00:00.000Z",
  };
  const event = { turnId: card.turnId, text: JSON.stringify(card) };
  const first = appendEvents([], {
    events: [
      { ...event, seq: 1, kind: "input" },
      { ...event, seq: 2, kind: "approval" },
    ],
  });
  const view = transcript(first);
  expect([...view.approvals.keys()]).toEqual(["2"]);
  expect(view.messages[1]?.parts).toEqual([
    {
      type: "text",
      text: "Synthetic support handoff for DEMO-1 and a simulated USD 12.00 refund. No real funds will move. Expires 2030-12-27T10:00:00.000Z.",
    },
  ]);
  const dispatched = appendEvents(first, { events: [{ ...event, seq: 3, kind: "dispatch" }] });
  expect(transcript(dispatched).approvals.size).toBe(0);
  expect(transcript(dispatched).messages.at(-1)?.parts).toEqual([
    {
      type: "text",
      text: "Synthetic support handoff for DEMO-1 and a simulated USD 12.00 refund — approved. Checking the simulated receipt.",
    },
  ]);
  const resumed = appendEvents(first, {
    events: [
      { ...event, seq: 2, kind: "approval" },
      { ...event, seq: 3, kind: "resolution", text: JSON.stringify({ ...card, outcome: "declined" }) },
    ],
  });
  expect(transcript(resumed).approvals.size).toBe(0);
  expect(transcript(resumed).messages.at(-1)?.parts).toEqual([
    {
      type: "text",
      text: "Synthetic support handoff for DEMO-1 and a simulated USD 12.00 refund — declined.",
    },
  ]);
});
