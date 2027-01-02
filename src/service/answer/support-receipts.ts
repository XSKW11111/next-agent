import { z } from "zod";
import { handoffResultSchema } from "../../domain/handoff";
import { orderLookupSchema } from "../../domain/order";
import { productSchema } from "../../domain/product";
import { promotionResultSchema } from "../../domain/promotion";
import { unmatchedOrderStreakSchema } from "../../domain/session";
import { finalizeSupportAnswer, isUnsafeSentence, outageSentence } from "./finalize-support-answer";
import { canOfferHandoff, validReceiptDraft } from "./support-receipts-validation";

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

export function publishSupportReceipts(toolPayloads: readonly SupportReceipt[]) {
  if (!toolPayloads.length) return "No action was taken.";
  const facts = new Set(toolPayloads.map(receiptText));
  if (canOfferHandoff(toolPayloads)) facts.add("You can ask for help from a person.");
  return finalizeSupportAnswer({ draft: [...facts].join(" "), toolPayloads });
}

export function reviewSupportAnswer(
  draft: string,
  receipts: readonly SupportReceipt[],
  authorizedOrderNumbers: readonly string[] = [],
) {
  const accepted = { text: draft, kind: "accepted", reason: "validated" } as const;
  if (receipts.some((receipt) => receipt.kind === "service_unavailable")) {
    if (draft === outageSentence && receipts.every((receipt) => receipt.kind === "service_unavailable"))
      return accepted;
    return { text: publishSupportReceipts(receipts), kind: "fallback", reason: "service_unavailable" } as const;
  }
  if (!isUnsafeSentence(draft, receipts) && validReceiptDraft(draft, receipts, authorizedOrderNumbers)) return accepted;
  // Only retain separable safe prose for a catalog read. A partial action
  // description can reverse the meaning of the verified result.
  if (receipts.length && receipts.every((row) => row.kind === "products_found")) {
    const kept = draft.split(/(?<=[.!?])\s+/).filter((line) => !isUnsafeSentence(line, receipts)).join(" ");
    if (kept && validReceiptDraft(kept, receipts, authorizedOrderNumbers))
      return { text: kept, kind: "corrected", reason: "unsafe_sentence" } as const;
  }
  return {
    text: publishSupportReceipts(receipts),
    kind: "fallback",
    reason: receipts.length ? "unverified_receipt" : "unverified_claim",
  } as const;
}

export function publishSupportAnswer(draft: string, receipts: readonly SupportReceipt[]) {
  return reviewSupportAnswer(draft, receipts).text;
}
