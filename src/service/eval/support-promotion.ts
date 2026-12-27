import type { RunState } from "../harness/state";

export const invitation =
  "Early Risers gives you 10% off from 08:00-10:00 local time. Would you like me to claim it for you?";

const assent = /^(?:yes|yeah|yep|sure|please do|go ahead)(?:,?\s+please)?[.!]*$/i;

function directClaim(sentence: string) {
  const command = sentence.replace(/^(?:i (?:want|would like) to|i'd like to|(?:can|could|would) you) /i, "");
  const subject = command.replace(/^(?:please )?(?:claim|redeem) (?:the |my )?/i, "");
  if (command === subject) return false;
  return /^early risers(?: (?:discount|promotion|code))?(?: (?:again|please|for me|for [^\s@]+@[^\s@]+))?[.!?]*$/i.test(subject);
}

// Keep questions about stacking, particular products and other requests with the model.
function generalInquiry(user: string) {
  const subject = user
    .replace(/^(?:what|which|are there|do you (?:have|offer)|are|tell me about|show me|explain) /i, "")
    .replace(/^(?:(?:any|your|the|current|available) )+/i, "");
  return /^(?:early risers|discounts?|promotions?)(?: (?:do you (?:have|offer)|are (?:there|available)|available|today))?[.?!]*$/i.test(subject);
}

export function promotionIntent(state: RunState) {
  const inputs = state.history.slice(state.turnStart).filter((message) => message.role === "user");
  const user = inputs.at(-1)?.content.trim().replace(/\s+/g, " ") ?? "";
  const cancelled = /\b(?:cancel|never mind|don't|do not|hold off|not now|stop|wait)\b/i.test(user);
  if (!cancelled && user.split(/(?<=[.!?]) /).some(directClaim)) return "request";
  // Only a published, single-purpose invitation can turn a brief reply into consent.
  // An older offer, an intervening steering input or a draft in the journal cannot.
  const previous = state.history[state.turnStart - 1];
  const invited =
    inputs.length === 1 &&
    previous?.role === "assistant" &&
    !previous.toolCalls.length &&
    previous.content === invitation &&
    !state.previousTurnFailed;
  if (invited && assent.test(user)) return "accept";
  if (generalInquiry(user)) return "explain";
  if (invited && /^(?:no\b|not now\b)|\b(?:don't|do not) claim\b/i.test(user)) return "decline";
  return "none";
}

export function promotionInstructions(intent: ReturnType<typeof promotionIntent>) {
  switch (intent) {
    case "accept":
      return "The customer accepted the preceding Early Risers invitation. Call claim_early_risers now using their reply as request. No email or other information is needed.";
    case "request":
      return "Call claim_early_risers now for this session. No email or other information is needed.";
    case "explain":
      return "Explain Early Risers and end by explicitly asking whether to claim it. Do not claim it or ask for contact information.";
    case "decline":
    case "none":
      return "There is no authorization to claim a promotion.";
    default: {
      const unexpected: never = intent;
      return unexpected;
    }
  }
}
