import { expect, it } from "vitest";
import { parseSupportReceipt, publishSupportAnswer } from "./support-receipts";

const products = { kind: "products_found" as const, products: [{ name: "Blue scarf", stockLevel: 2 }] };
const claimOutage = { kind: "service_unavailable" as const, tool: "claim_early_risers" };
const pending = parseSupportReceipt("capture_handoff", {
  kind: "handoff_proposed",
  draft: { contactEmail: "case@example.org", reason: "Change the delivery" },
});
if (!pending) throw Error("Invalid proposal");
const falseSuccess = "Your discount was applied and your case was opened.";

it("does not expose an invented success or lose a read when the action service is unavailable", () => {
  expect(publishSupportAnswer(falseSuccess, [claimOutage, products])).toBe(
    "That service is temporarily unavailable. Blue scarf has 2 in stock.",
  );
});

it("separates a pending proposal and an ineligible claim from the model draft", () => {
  expect(publishSupportAnswer(falseSuccess, [
    pending,
    { kind: "promotion_ineligible", reason: "timezone_unresolved" },
  ])).toBe(
    "Your request for a person is pending. Choose Confirm to open a case or Cancel to discard the request. " +
    "I couldn't verify the local time for Early Risers, so no code was issued.",
  );
});

it("uses only the matching tool's validated result as evidence", () => {
  expect(parseSupportReceipt("claim_early_risers", pending)).toBeUndefined();
  expect(parseSupportReceipt("capture_handoff", claimOutage)).toBeUndefined();
  expect(parseSupportReceipt("claim_early_risers", { kind: "promotion_eligible" })).toBeUndefined();
  expect(parseSupportReceipt("capture_handoff", pending)).toMatchObject({ kind: "handoff_proposed" });
});

it("reports the actual issued code once alongside a tracked order", () => {
  const claim = parseSupportReceipt("claim_early_risers", {
    kind: "promotion_eligible",
    campaign: "Early Risers",
    code: "EARLY-A8BA32BA",
    discountPercent: 10,
    validOn: "2026-10-01",
    expiresAt: "2026-10-02T00:00:00Z",
    timezone: "UTC",
  });
  const orders = parseSupportReceipt("lookup_order", {
    kind: "orders_found",
    orders: [{
      orderNumber: "#Q126",
      status: "shipped",
      tracking: { kind: "tracked", trackingNumber: "T3", trackingUrl: "https://track.example/T3" },
    }],
    unmatched_order_count: 0,
    handoff_eligible: false,
  });
  if (!claim || !orders) throw Error("Invalid receipt");
  expect(publishSupportAnswer("Your code is EARLY-FAKENEWS.", [orders, claim, claim])).toBe(
    "#Q126 is shipped. https://track.example/T3 Your Early Risers code is EARLY-A8BA32BA for 10% off. The local claim window is 08:00-10:00.",
  );
});

it("keeps the filtered model response for read-only requests", () => {
  expect(publishSupportAnswer("A blue scarf is available. Try EARLY-FAKENEWS.", [products])).toBe(
    "A blue scarf is available.",
  );
});

it("preserves the catalog status label on the referenced order without rewriting other answers", () => {
  const lookup = parseSupportReceipt("lookup_order", {
    kind: "orders_found",
    orders: [{ orderNumber: "#N805", status: "awaiting-pickup", tracking: { kind: "untracked" } }],
  });
  if (!lookup) throw Error("Invalid order lookup");
  const draft = "#N805 is awaiting pickup. Bring the items awaiting pickup to the service desk.";
  expect(publishSupportAnswer(draft, [lookup])).toBe(
    "#N805 is awaiting-pickup. Bring the items awaiting pickup to the service desk.",
  );
});

it("keeps a question about opening a case while blocking a fabricated escalation", () => {
  const question = "Would you like a person to open a case?";
  expect(publishSupportAnswer(question, [])).toBe(question);
  expect(publishSupportAnswer("I have escalated this to our team.", [])).toBe("No action was taken.");
});

function missedOrder(streak: number, eligible: boolean) {
  const receipt = parseSupportReceipt("lookup_order", {
    kind: "order_not_found",
    message: "No order matches that number.",
    otherOrders: [{ orderNumber: "***AZ" }, { orderNumber: "***19" }],
    unmatched_order_count: streak,
    handoff_eligible: eligible,
  });
  if (!receipt) throw Error("Missing order receipt");
  return receipt;
}

it("retains exact masks without allowing a premature person offer or invented order number", () => {
  const draft = "Your other orders include #N119. Please share your email so a person can help.";
  const expected = "No order matches that number. Other orders on file include ***AZ, ***19.";
  expect(publishSupportAnswer(draft, [missedOrder(1, false)])).toBe(expected);
  expect(publishSupportAnswer(draft, [missedOrder(1, true)])).toBe(expected);
  expect(publishSupportAnswer(draft, [missedOrder(2, false)])).toBe(expected);
  expect(publishSupportAnswer(draft, [missedOrder(2, true)])).toBe(
    expected + " You can ask for help from a person.",
  );
});

it("keeps mixed facts and does not offer a second handoff when one is pending", () => {
  expect(publishSupportAnswer(falseSuccess, [missedOrder(2, true), products, pending])).toBe(
    "No order matches that number. Other orders on file include ***AZ, ***19. " +
    "Blue scarf has 2 in stock. Your request for a person is pending. Choose Confirm to open a case or Cancel to discard the request.",
  );
});

it("withholds the offer after a later match resets the streak", () => {
  const found = parseSupportReceipt("lookup_order", {
    kind: "orders_found",
    orders: [{ orderNumber: "#N805", status: "processing", tracking: { kind: "untracked" } }],
  });
  if (!found) throw Error("Missing matching order");
  expect(publishSupportAnswer(falseSuccess, [missedOrder(2, true), found])).toBe(
    "No order matches that number. Other orders on file include ***AZ, ***19. #N805 is processing.",
  );
});
