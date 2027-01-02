import { z } from "zod";
import { orderNumberSchema } from "../../../domain/order";
import type { RunState } from "../../harness/state";

const args = z.strictObject({ email: z.email(), order_number: orderNumberSchema.optional() });

function customerRequest(text: string) {
  const addresses = text.match(/[\w.%+-]+@[\w.-]+\.[a-z]+/gi) ?? [];
  const email = addresses.length === 1 ? z.email().safeParse(addresses[0]).data?.toLowerCase() : undefined;
  const prose = text.replace(/[\w.%+-]+@[\w.-]+\.[a-z]+/gi, "");
  const numbers = (prose.match(/#[\w-]+|\b[A-Za-z]+\d{2,}\b/g) ?? [])
    .map((value) => orderNumberSchema.parse(value));
  const asks = /\b(?:where|when|check|look up|locate|track|list|show|find|status|what|which)\b/i.test(prose);
  const lookup = asks && (/\b(?:orders?|tracking|shipments?)\b/i.test(prose) || numbers.length > 0);
  const refused = /\b(?:never ?mind|don['’]t|do not|cancel|stop|hold off)\b/i.test(prose);
  return { email, numbers, lookup: lookup && !refused, hasAddress: addresses.length > 0 };
}

// A person’s contact address is not a lookup grant. A follow-up can reuse only
// the customer identity from their immediately preceding order request.
export function orderAccess(state: RunState, user: string) {
  const current = customerRequest(user);
  if (!current.lookup) return;
  let email = current.email;
  if (!current.hasAddress && !state.previousTurnFailed && state.goalStart === undefined) {
    const prior = state.history.slice(0, state.turnStart).filter((message) => message.role === "user").at(-1);
    const request = prior && customerRequest(prior.content);
    if (request?.lookup) email = request.email;
  }
  if (!email) return;
  const numbers = new Set<string | undefined>(current.numbers.length ? current.numbers : [undefined]);
  return { email, numbers };
}

export function authorizedLookup(access: ReturnType<typeof orderAccess>, input: unknown) {
  const parsed = args.safeParse(input);
  if (!parsed.success || !access || parsed.data.email.toLowerCase() !== access.email ||
      !access.numbers.has(parsed.data.order_number)) return;
  return parsed.data;
}
