import { z } from "zod";
import type { RunState } from "../../harness/state";
import type { Lease } from "../../harness/store";

export const pendingClaim = "support.claim_early_risers";
export const pendingContact = "support.handoff_contact";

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
  const person = /^(?:an? )?(?:real )?(?:person|human|representative|agent|handoff)\b/i;
  if (subject === command || !person.test(subject)) return false;
  const qualifier = subject.replace(person, "").replace(/[.!?]+$/, "").trim();
  return !qualifier || /^(?:please|to help me(?: \w+ my \w+)?|(?:about|with|for) (?:my|the) \w+)$/i.test(qualifier);
}

// A direct request grants only the action named by the customer. Unrecognized
// additional instructions require clarification, even after a valid request.
function explicitRequest(text: string, action: (sentence: string) => boolean) {
  const sentences = text.split(/(?<=[.!?]) /);
  const details = /^(?:(?:contact me at|my email is)(?: [^\s@]+@[^\s@]+)?|I have no code|(?:the reason is )?(?:my|the) (?:shipment|order) needs (?:help|a person))?[ .!]*$/i;
  const inquiry = /^(?:where|which|what) [^.!?]+\?$/i;
  return sentences.some(action) && sentences.every((part) =>
    action(part) || details.test(part) || inquiry.test(part),
  );
}

function handoffIntent(
  request: string,
  addresses: readonly string[],
  pendingKind: string | undefined,
  cancelled: boolean,
) {
  if (cancelled) return;
  const pending = pendingKind === pendingContact && /^(?:contact me at|my email is|use)?[ .!]*$/i.test(request);
  if (!pending && !explicitRequest(request, requestsPerson)) return;
  const contact = addresses.length === 1 && contactEmail.safeParse(addresses[0]).data;
  return contact ? { kind: "requested", contact } as const : { kind: "needs-contact" } as const;
}

function promotionIntent(user: string, pendingKind: string | undefined, cancelled: boolean) {
  if (!cancelled && explicitRequest(user, directClaim)) return "request";
  if (pendingKind === pendingClaim && assent.test(user)) return "accept";
  if (generalInquiry(user)) return "explain";
  if (cancelled && (pendingKind === pendingClaim || /\bearly risers\b/i.test(user))) return "decline";
  return "none";
}

export function supportIntent(state: RunState, lease: Pick<Lease, "id" | "session_id" | "root_id">) {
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
    /\b(?:withdraw|revoke|changed my mind|forget (?:it|that)|disregard|never|nevermind|don['’]t|do not|not to|if|unless|hold off|not now|stop|wait)\b/i.test(prose) ||
    /(?:^|[.,!?;]\s*)(?:actually[, ]+)?(?:please )?(?:no(?: thanks)?|cancel(?: it| that)?)(?:[.,!?;]|$)/i.test(prose);
  const cancelClaim = cancelled || /\bcancel (?:the |my )?(?:claim|discount|promotion)\b/i.test(prose);
  const cancelHandoff = cancelled || /\bcancel (?:the |my )?(?:handoff|case|request)\b/i.test(prose);
  // The driver binds this grant to the immediately preceding successful turn.
  // Neither the prior conversation text nor a tool argument is an authority.
  const action = state.pendingAction;
  const pendingKind =
    inputs.length === 1 && !state.previousTurnFailed && state.goalStart === undefined &&
    action && action.sessionId === lease.session_id && lease.root_id === lease.session_id &&
    action.originTurnId !== lease.id
      ? action.kind
      : undefined;
  return {
    user,
    promotion: promotionIntent(user, pendingKind, cancelClaim),
    handoff: handoffIntent(prose, addresses, pendingKind, cancelHandoff),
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
