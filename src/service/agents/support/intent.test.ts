import { expect, it } from "vitest";
import { runSchema } from "../../harness/state";
import { contactQuestion, invitation, supportIntent } from "./intent";

const sessionId = crypto.randomUUID();
const pendingAction = {
  kind: "support.claim_early_risers",
  id: crypto.randomUUID(),
  originTurnId: crypto.randomUUID(),
  goalVersion: 1,
  sessionId,
};
const lease = { id: crypto.randomUUID(), session_id: sessionId, root_id: sessionId };

function acceptance(question: string, response: string, action?: typeof pendingAction) {
  const state = runSchema.parse({
    turnStart: 1,
    history: [
      { role: "assistant", content: question, toolCalls: [] },
      { role: "user", content: response },
    ],
    pendingAction: action,
  });
  return supportIntent(state, lease);
}

it("does not use copied assistant text or an unrelated pending action to authorize a follow-up", () => {
  expect(acceptance(invitation, "yes").promotion).toBe("none");
  expect(acceptance(contactQuestion, "customer@example.com").handoff).toBeUndefined();
  expect(acceptance(invitation, "yes", { ...pendingAction, kind: "another_app" }).promotion).toBe("none");
  expect(acceptance(invitation, "yes", { ...pendingAction, sessionId: crypto.randomUUID() }).promotion).toBe("none");
  expect(acceptance(invitation, "yes", { ...pendingAction, originTurnId: lease.id }).promotion).toBe("none");
});

it("accepts a structured grant regardless of earlier phrasing and refuses withdrawal", () => {
  expect(acceptance("Want to claim?", "Please do.", pendingAction).promotion).toBe("accept");
  expect(acceptance("Want to claim?", "Actually, no.", pendingAction).promotion).toBe("decline");
  expect(acceptance("Which address?", "Contact me at me@example.com.", {
    ...pendingAction, kind: "support.handoff_contact",
  }).handoff).toEqual({ kind: "requested", contact: "me@example.com" });
});

it("does not infer an immediate action from hypothetical or withdrawn requests", () => {
  expect(acceptance("", "Claim Early Risers. I changed my mind.").promotion).toBe("decline");
  for (const text of [
    "I want a person only if this fails. My email is me@example.com.",
    "I need a person to explain what a handoff is, not to contact me. My email is me@example.com.",
    "I want a person. Actually please do not proceed. My email is me@example.com.",
  ]) {
    expect(acceptance("", text).handoff).toBeUndefined();
  }
});
