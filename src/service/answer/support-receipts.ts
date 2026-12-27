import { z } from "zod";
import { handoffResultSchema } from "../../domain/handoff";
import { orderLookupSchema } from "../../domain/order";
import { productSchema } from "../../domain/product";
import { promotionResultSchema } from "../../domain/promotion";
import { personOffer, unmatchedOrderStreakSchema } from "../../domain/session";
import { finalizeSupportAnswer } from "./finalize-support-answer";

const catalogResult = z.union([
  z.object({
    kind: z.literal("products_found"),
    products: z.array(productSchema),
    alternatives: z.array(productSchema).optional(),
  }),
  z.object({ kind: z.enum(["filters_rejected", "request_rejected"]) }),
]);
const [found, missed] = orderLookupSchema.options;
const orderResult = z.union([
  found.strip(),
  missed.strip().extend({
    unmatched_order_count: unmatchedOrderStreakSchema.optional(),
    handoff_eligible: z.boolean().optional(),
  }),
]);
const unavailable = z.strictObject({ kind: z.literal("service_unavailable"), tool: z.string() });

export function parseSupportReceipt(name: string, payload: unknown) {
  const outage = unavailable.safeParse(payload);
  if (outage.success) return outage.data.tool === name ? outage.data : undefined;
  switch (name) {
    case "capture_handoff":
      return handoffResultSchema.safeParse(payload).data;
    case "claim_early_risers":
      return promotionResultSchema.safeParse(payload).data;
    case "lookup_order":
      return orderResult.safeParse(payload).data;
    case "search_products":
      return catalogResult.safeParse(payload).data;
    default:
      return undefined;
  }
}

export type SupportReceipt = NonNullable<ReturnType<typeof parseSupportReceipt>>;

function receiptText(receipt: SupportReceipt): string {
  switch (receipt.kind) {
    case "handoff_proposed":
      return "Your request for a person is pending. Choose Confirm to open a case or Cancel to discard the request.";
    case "promotion_eligible":
      return `Your ${receipt.campaign} code is ${receipt.code} for ${receipt.discountPercent}% off. The local claim window is 08:00-10:00.`;
    case "promotion_ineligible":
      if (receipt.reason === "timezone_unresolved")
        return "I couldn't verify the local time for Early Risers, so no code was issued.";
      return `Early Risers is available ${receipt.window} local time. No code was issued outside that window.`;
    case "orders_found":
      return receipt.orders.map((order) => {
        const tracking = order.tracking.kind === "tracked" ? " " + order.tracking.trackingUrl : "";
        return `${order.orderNumber} is ${order.status}.${tracking}`;
      }).join(" ");
    case "order_not_found": {
      const masks = receipt.otherOrders.map((order) => order.orderNumber);
      return masks.length ? receipt.message + " Other orders on file include " + masks.join(", ") + "." : receipt.message;
    }
    case "products_found": {
      const stock = (row: z.infer<typeof productSchema>) => `${row.name} has ${row.stockLevel} in stock.`;
      if (receipt.products.length) return receipt.products.map(stock).join(" ");
      if (receipt.alternatives?.length) return "Alternatives include the following. " + receipt.alternatives.map(stock).join(" ");
      return "No matching products were found.";
    }
    case "filters_rejected":
    case "request_rejected":
      return "I couldn't search the catalog with those filters.";
    case "service_unavailable":
      return "";
    default: {
      const unexpected: never = receipt;
      return unexpected;
    }
  }
}

function isAction(receipt: SupportReceipt) {
  if (receipt.kind === "service_unavailable")
    return receipt.tool === "capture_handoff" || receipt.tool === "claim_early_risers";
  return receipt.kind === "handoff_proposed" || receipt.kind === "promotion_eligible" ||
    receipt.kind === "promotion_ineligible";
}

function restoreOrderLabels(draft: string, receipts: readonly SupportReceipt[]) {
  const orders = receipts.flatMap((row) => row.kind === "orders_found" ? row.orders : []);
  if (!orders.length) return draft;
  return draft.split(/(?<=[.!?])\s+/).map((sentence) => {
    const references = sentence.match(/#[\w-]+/g);
    for (const { orderNumber, status } of orders) {
      if (!references?.includes(orderNumber) || !/^[a-z]+(?:-[a-z]+)+$/i.test(status)) continue;
      const spelling = new RegExp("\\b" + status.replaceAll("-", " ") + "\\b", "gi");
      sentence = sentence.replace(spelling, status);
    }
    return sentence;
  }).join(" ");
}

export function publishSupportReceipts(toolPayloads: readonly SupportReceipt[]) {
  if (!toolPayloads.length) return "No action was taken.";
  const facts = new Set(toolPayloads.map(receiptText));
  const lastLookup = toolPayloads
    .filter((row) => row.kind === "orders_found" || row.kind === "order_not_found")
    .at(-1);
  if (
    lastLookup?.kind === "order_not_found" &&
    lastLookup.handoff_eligible &&
    lastLookup.unmatched_order_count !== undefined &&
    personOffer(lastLookup.unmatched_order_count).kind === "person_offer" &&
    !toolPayloads.some((row) => row.kind === "handoff_proposed")
  ) facts.add("You can ask for help from a person.");
  return finalizeSupportAnswer({ draft: [...facts].join(" "), toolPayloads });
}

function describesAction(draft: string) {
  return draft.split(/(?<=[.!?])\s+/).some((sentence) => {
    const proposal = /\b(?:case|ticket|handoff|escalation|request)\b/i.test(sentence);
    const promotion = /\b(?:early risers|promotion|discount|code)\b/i.test(sentence);
    if (/\bescalated\b/i.test(sentence)) return true;
    if (proposal && /\b(?:opened|is open|created|filed|raised|submitted|proposed|confirmed|sent|pending)\b/i.test(sentence))
      return true;
    return promotion && /\b(?:applied|issued|claimed|redeemed|activated|granted)\b/i.test(sentence);
  });
}

export function publishSupportAnswer(draft: string, toolPayloads: readonly SupportReceipt[]) {
  // A mixed draft can claim success anywhere, including in a sentence about a read.
  // Publish the validated facts together without trusting any fragment of that draft.
  if (toolPayloads.some((row) => isAction(row) || row.kind === "order_not_found"))
    return publishSupportReceipts(toolPayloads);
  const text = finalizeSupportAnswer({ draft: restoreOrderLabels(draft, toolPayloads), toolPayloads });
  if (describesAction(text)) return publishSupportReceipts(toolPayloads);
  return text;
}
