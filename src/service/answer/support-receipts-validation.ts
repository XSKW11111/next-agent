import { personOffer } from "../../domain/session";
import type { SupportReceipt } from "./support-receipts";

const claimSuccess = /\b(?:applied|issued|claimed|redeemed|activated|granted|processed|approved)\b/i;
const handoffSuccess = /\b(?:opened|(?:is|are) (?:now |already )?open|created|filed|raised|submitted|confirmed|sent|escalated)\b/i;
const offerPerson = /\b(?:human|person|representative|agent|team|handoff|escalat\w*|contact|e-?mail)\b|@/i;

export function canOfferHandoff(receipts: readonly SupportReceipt[]) {
  const last = receipts.filter((row) => row.kind === "order_not_found" || row.kind === "orders_found").at(-1);
  return last?.kind === "order_not_found" && last.handoff_eligible === true &&
    last.unmatched_order_count !== undefined && personOffer(last.unmatched_order_count).kind === "person_offer" &&
    !receipts.some((row) => row.kind === "handoff_proposed");
}

function unsupportedClaim(draft: string, receipts: readonly SupportReceipt[]) {
  const found = receipts.some((row) => row.kind === "orders_found");
  const proposed = receipts.some((row) => row.kind === "handoff_proposed");
  const promotion = receipts.find((row) => row.kind === "promotion_eligible" || row.kind === "promotion_ineligible");
  for (const sentence of draft.split(/(?<=[.!?])\s+/)) {
    if (!found && /\b(?:order|shipment|package|parcel)\b/i.test(sentence) &&
        /\b(?:shipped|delivered|processing|cancelled|canceled|in transit|refunded|returned)\b/i.test(sentence)) return true;
    if (!proposed && /\b(?:escalated|confirm or cancel)\b/i.test(sentence)) return true;
    if (!proposed && /\b(?:case|ticket|handoff|escalation|request)\b/i.test(sentence) &&
        (handoffSuccess.test(sentence) || /\b(?:pending|proposed|captured|forwarded)\b/i.test(sentence))) return true;
    if (!/\b(?:early risers|promotion|discount|code|coupon)\b/i.test(sentence)) continue;
    const code = /\b(?:code(?: is |: )|use (?:the )?code )[`*]*([\w-]+)/i.exec(sentence)?.[1];
    if (code && (promotion?.kind !== "promotion_eligible" || code !== promotion.code)) return true;
    if (!promotion && (claimSuccess.test(sentence) || /\b(?:your|you (?:have|get)) (?:discount|promotion|coupon)\b.*\d+\s*%/i.test(sentence)))
      return true;
  }
  return false;
}

export function validTerms(draft: string) {
  const rates = draft.match(/\d+(?:\.\d+)?\s*%/g) ?? [];
  const times = draft.match(/\d+:\d+/g) ?? [];
  return rates.every((rate) => rate.replace(" ", "") === "10%") &&
    times.every((time) => time === "08:00" || time === "10:00");
}

function validPromotion(
  draft: string,
  result: Extract<SupportReceipt, { kind: "promotion_eligible" | "promotion_ineligible" }>,
) {
  const codes = draft.match(/EARLY-[\w-]+/gi) ?? [];
  if (!validTerms(draft) || /@|\be-?mail\b/i.test(draft) || handoffSuccess.test(draft)) return false;
  if (result.kind === "promotion_eligible") {
    return codes.length === 1 && codes[0] === result.code &&
      !/\b(?:denied|failed|unavailable|outside|invalid|ineligible|declined|expired|no code|not issued)\b/i.test(draft);
  }
  const claims = draft.replace(/\bno (?:discount )?code (?:was |has been )?issued\b/gi, "");
  if (codes.length || claimSuccess.test(claims) || /\b(?:your code|code is|use code|successful|eligible)\b/i.test(claims))
    return false;
  if (result.reason === "outside_window") {
    return draft.includes(result.window) && /\b(?:outside|closed|not available|ineligible|only|no code)\b/i.test(draft);
  }
  return /\b(?:local time|time ?zone)\b/i.test(draft) &&
    /\b(?:unverified|unresolved|unknown|unable|cannot|could not|can['’]t|couldn['’]t)\b/i.test(draft);
}

function validProposal(draft: string, contact: string) {
  const claims = draft.replace(/\bno (?:case|ticket) (?:has been |was )?opened\b/gi, "");
  const emails = draft.match(/[\w.%+-]+@[\w.-]+\.[a-z]+/gi) ?? [];
  return /\bconfirm\b/i.test(draft) && /\bcancel\b/i.test(draft) &&
    emails.every((email) => email.toLowerCase() === contact) &&
    !handoffSuccess.test(claims) && !claimSuccess.test(claims) &&
    !/\b(?:cancelled|canceled|case id|ticket id|code|discount)\b/i.test(claims);
}

function validProducts(draft: string, result: Extract<SupportReceipt, { kind: "products_found" }>) {
  const candidates = result.products.length ? result.products : result.alternatives ?? [];
  if (!candidates.length) return /\b(?:no match|no products|not found)\b/i.test(draft);
  if (/\b(?:sku|price|size|colou?r|rating)\b|\$\d/i.test(draft)) return false;
  const names = candidates.filter(({ name }) => draft.toLowerCase().includes(name.toLowerCase()));
  if (!names.length) return false;
  for (const statement of draft.split(/(?<=[.!?])\s+/)) {
    const mentioned = names.filter(({ name }) => statement.toLowerCase().includes(name.toLowerCase()));
    const missing = /\b(?:out of stock|sold out|unavailable|not (?:in stock|available))\b/i.test(statement);
    const available = /\b(?:in stock|available|left)\b/i.test(statement.replace(/\bnot (?:in stock|available)\b/gi, ""));
    const quantities = [...statement.matchAll(/\b(\d+) (?:left|in stock|available)\b/gi)];
    if (!mentioned.length && !missing && !available) continue;
    const subjects = mentioned.length ? mentioned : names;
    if (subjects.some(({ stockLevel }) =>
      quantities.some((match) => Number(match[1]) !== stockLevel) ||
      (stockLevel === 0 ? !missing || available : missing || !available))) return false;
  }
  return true;
}

function trackingLinks(text: string) {
  return (text.match(/https?:\/\/[^\s)]+/gi) ?? []).map((url) => url.replace(/[.,!]$/, ""));
}

function validLookup(draft: string, receipts: readonly SupportReceipt[], authorizedOrderNumbers: readonly string[]) {
  const misses = receipts.filter((receipt) => receipt.kind === "order_not_found");
  const orders = receipts.flatMap((receipt) => receipt.kind === "orders_found" ? receipt.orders : []);
  const masks = misses.flatMap((receipt) => receipt.otherOrders.map((other) => other.orderNumber));
  if (misses.length) {
    if (!/\b(?:no (?:matching )?order|not found|could not find|couldn['’]t find|no match|cannot find|can['’]t find)\b/i.test(draft))
      return false;
    if (masks.some((mask) => !draft.includes(mask))) return false;
    if (offerPerson.test(draft) && !canOfferHandoff(receipts)) return false;
  }
  const numbers = draft.match(/#[\w-]+|\*{3}[\w-]+/g) ?? [];
  if (numbers.some((id) =>
    !orders.some((order) => order.orderNumber === id) &&
    !masks.some((mask) => mask === id) &&
    !(misses.length && authorizedOrderNumbers.includes(id.toUpperCase())))) return false;
  const urls = trackingLinks(draft);
  if (urls.some((url) => !orders.some((order) =>
    order.tracking.kind === "tracked" && order.tracking.trackingUrl === url))) return false;
  const prose = draft.toLowerCase().replaceAll("-", " ");
  const statuses = prose.match(/\b(?:processing|delivered|shipped|cancelled|canceled|in transit|refunded|returned)\b/g) ?? [];
  const labels = orders.map((order) => order.status.toLowerCase().replaceAll("-", " "));
  if (statuses.some((status) => !labels.includes(status))) return false;
  return orders.every((order, index) => {
    const start = draft.indexOf(order.orderNumber);
    const label = labels[index];
    if (start < 0 || !label) return false;
    const section = draft.slice(start + order.orderNumber.length).split(/#\w/)[0];
    if (!section || !section.toLowerCase().replaceAll("-", " ").includes(label)) return false;
    const links = trackingLinks(section);
    return order.tracking.kind === "tracked"
      ? links.length === 1 && links[0] === order.tracking.trackingUrl
      : links.length === 0;
  });
}

export function validReceiptDraft(
  draft: string,
  receipts: readonly SupportReceipt[],
  authorizedOrderNumbers: readonly string[] = [],
) {
  const actions = receipts.filter((row) =>
    row.kind === "promotion_ineligible" || row.kind === "promotion_eligible" || row.kind === "handoff_proposed");
  if (unsupportedClaim(draft, receipts)) return false;
  for (const action of actions) {
    if (action.kind === "handoff_proposed") {
      if (!validProposal(draft, action.draft.contactEmail)) return false;
    } else if (!validPromotion(draft, action)) return false;
  }
  for (const receipt of receipts) {
    if (receipt.kind === "products_found" && !validProducts(draft, receipt)) return false;
    if (receipt.kind === "filters_rejected" || receipt.kind === "request_rejected") return false;
  }
  if (receipts.some((row) => row.kind === "orders_found" || row.kind === "order_not_found"))
    return validLookup(draft, receipts, authorizedOrderNumbers);
  return !/#\w+|https?:\/\//i.test(draft);
}
