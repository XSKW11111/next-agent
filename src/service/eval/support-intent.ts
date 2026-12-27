import { z } from "zod";
import type { RunState } from "../harness/state";

export const invitation =
  "Early Risers gives you 10% off from 08:00-10:00 local time. Would you like me to claim it for you?";

const assent = /^(?:yes|yeah|yep|sure|please do|go ahead)(?:,?\s+please)?[.!]*$/i;

function directClaim(sentence: string) {
  if (sentence.includes("?") && !/^(can|could|would) you /i.test(sentence)) return false;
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

export const contactQuestion = "Which email address should a person use to contact you?";
const contactEmail = z.email();

function requestsPerson(sentence: string) {
  const command = sentence.replace(/^(?:(?:can|could|would) you |please )/i, "");
  const subject = command
    .replace(/^(?:i (?:want|need|would like)|i'd like) (?:to )?/i, "")
    .replace(/^(?:(?:speak|talk) (?:to|with)|connect me (?:to|with)|contact|request) /i, "");
  return subject !== command && /^(?:an? )?(?:real )?(?:person|human|representative|agent|handoff)\b/i.test(subject);
}

function handoffIntent(
  request: string,
  addresses: readonly string[],
  previous: string | undefined,
  cancelled: boolean,
) {
  if (cancelled) return;
  const pending = previous === contactQuestion && /^(?:contact me at|my email is|use)?[ .!]*$/i.test(request);
  if (!pending && !request.split(/(?<=[.!?]) /).some(requestsPerson)) return;
  const contact = addresses.length === 1 && contactEmail.safeParse(addresses[0]).data;
  return contact ? { kind: "requested", contact } as const : { kind: "needs-contact" } as const;
}

function promotionIntent(user: string, previous: string | undefined, cancelled: boolean) {
  if (!cancelled && user.split(/(?<=[.!?]) /).some(directClaim)) return "request";
  if (previous === invitation && assent.test(user)) return "accept";
  if (generalInquiry(user)) return "explain";
  if (cancelled && (previous === invitation || /\bearly risers\b/i.test(user))) return "decline";
  return "none";
}

export function supportIntent(state: RunState) {
  const inputs = state.history.slice(state.turnStart).filter((message) => message.role === "user");
  const user = inputs.at(-1)?.content.trim().replace(/\s+/g, " ") ?? "";
  const addresses: string[] = [];
  // Preserve sentence boundaries when a contact address comes before the request.
  const prose = user.split(" ").map((word) => {
    if (!word.includes("@")) return word;
    const address = word.replace(/[.,!?]+$/, "");
    addresses.push(address.toLowerCase());
    return word.slice(address.length);
  }).join(" ").trim();
  const cancelled =
    /\b(?:never ?mind|don['’]t|do not|hold off|not now|stop|wait)\b/i.test(prose) ||
    /(?:^|[.,!?;]\s*)(?:actually[, ]+)?(?:no(?: thanks)?|cancel(?: it| that)?)(?:[.,!?;]|$)/i.test(prose);
  const cancelClaim = cancelled || /\bcancel (?:the |my )?(?:claim|discount|promotion)\b/i.test(prose);
  const cancelHandoff = cancelled || /\bcancel (?:the |my )?(?:handoff|case|request)\b/i.test(prose);
  // Only the immediately preceding published question can give a short reply meaning.
  const last = state.history[state.turnStart - 1];
  const previous =
    inputs.length === 1 && last?.role === "assistant" && !last.toolCalls.length && !state.previousTurnFailed
      ? last.content
      : undefined;
  return {
    user,
    promotion: promotionIntent(user, previous, cancelClaim),
    handoff: handoffIntent(prose, addresses, previous, cancelHandoff),
  } as const;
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
      return "";
    default: {
      const unexpected: never = intent;
      return unexpected;
    }
  }
}
