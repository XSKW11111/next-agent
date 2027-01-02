import { expect, it } from "vitest";
import { parseSupportReceipt, publishSupportAnswer, reviewSupportAnswer } from "./support-receipts";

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

it("preserves natural status spelling and original whitespace", () => {
  const lookup = parseSupportReceipt("lookup_order", {
    kind: "orders_found",
    orders: [{ orderNumber: "#N805", status: "awaiting-pickup", tracking: { kind: "untracked" } }],
  });
  if (!lookup) throw Error("Invalid order lookup");
  const draft = "#N805 is awaiting pickup.\n\nBring the items awaiting pickup to the service desk.";
  expect(publishSupportAnswer(draft, [lookup])).toBe(draft);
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

it("keeps a grounded masked lookup and its original formatting", () => {
  const draft = "I could not find that order.\nYour other orders are ***AZ and ***19.";
  expect(publishSupportAnswer(draft, [missedOrder(1, false)])).toBe(draft);
});

it("preserves a verified claim verbatim but never substitutes a wrong code or rate", () => {
  const receipt = parseSupportReceipt("claim_early_risers", {
    kind: "promotion_eligible", campaign: "Early Risers", code: "EARLY-C1A1B2C3", discountPercent: 10,
    validOn: "2026-10-01", expiresAt: "2026-10-02T00:00:00Z", timezone: "UTC",
  });
  if (!receipt) throw Error("Missing claim");
  const correct = "Use EARLY-C1A1B2C3 at checkout for 10% off.\nEarly Risers runs 08:00-10:00.";
  expect(publishSupportAnswer(correct, [receipt])).toBe(correct);
  for (const invalid of [correct.replace("10%", "50%"), correct.replace("C1A1", "C2C2"),
    correct + " We opened your case.", correct + " Try EARLY-FORGERY1 too."]) {
    expect(publishSupportAnswer(invalid, [receipt])).toBe(
      "Your Early Risers code is EARLY-C1A1B2C3 for 10% off. The local claim window is 08:00-10:00.",
    );
  }
});

it("preserves a valid denial but rejects invented codes, successful claims and email requests", () => {
  const result = { kind: "promotion_ineligible", reason: "timezone_unresolved" } as const;
  const correct = "Early Risers could not verify your local time, so no code was issued.";
  expect(publishSupportAnswer(correct, [result])).toBe(correct);
  for (const suffix of [" Your code is EARLY-10.", " Your discount was applied.", " Please send your email."]) {
    expect(publishSupportAnswer(correct + suffix, [result])).toBe(
      "I couldn't verify the local time for Early Risers, so no code was issued.",
    );
  }
});

it("never publishes a fabricated order status or tracking URL", () => {
  const found = parseSupportReceipt("lookup_order", {
    kind: "orders_found",
    orders: [{ orderNumber: "#N805", status: "processing", tracking: { kind: "untracked" } }],
  });
  if (!found) throw Error("Missing lookup");
  expect(publishSupportAnswer("#N805 shipped at https://example.org/fake.", [found])).toBe("#N805 is processing.");
  expect(publishSupportAnswer("#N805 is processing. It is delivered.", [found])).toBe("#N805 is processing.");
});

it("does not replace a valid mixed draft just because two results were returned", () => {
  const text = "The blue scarf is in stock.\nYour handoff is pending. Choose Confirm or Cancel.";
  expect(publishSupportAnswer(text, [products, pending])).toBe(text);
  expect(publishSupportAnswer("Choose Confirm or Cancel.", [products, pending])).toContain("Blue scarf has 2 in stock.");
});

it("preserves a proposal which clearly denies that a case already exists", () => {
  const text = "No case has been opened. Please Confirm or Cancel the proposal.";
  expect(publishSupportAnswer(text, [pending])).toBe(text);
});

it("requires evidence for stock, contact and order claims", () => {
  expect(publishSupportAnswer("The blue scarf is out of stock.", [products])).toBe("Blue scarf has 2 in stock.");
  expect(publishSupportAnswer("Your order #A123 shipped.", [])).toBe("No action was taken.");
  expect(publishSupportAnswer("Your handoff to fake@example.com is ready. Choose Confirm or Cancel.", [pending]))
    .toBe("Your request for a person is pending. Choose Confirm to open a case or Cancel to discard the request.");
});

it("checks every stock statement and quantity against the catalog", () => {
  for (const suffix of [" Blue scarf is sold out.", " Blue scarf has 8 left.", " But 9 available."]) {
    expect(publishSupportAnswer("Blue scarf has 2 in stock." + suffix, [products])).toBe("Blue scarf has 2 in stock.");
  }
});

it("binds each tracking link to the order it describes", () => {
  const found = parseSupportReceipt("lookup_order", {
    kind: "orders_found",
    orders: ["#A1", "#B2"].map((orderNumber, index) => ({
      orderNumber, status: "shipped",
      tracking: { kind: "tracked", trackingNumber: String(index), trackingUrl: "https://tracker.example/" + index },
    })),
  });
  if (!found) throw Error("Missing tracked orders");
  const swapped = "#A1 shipped https://tracker.example/1. #B2 shipped https://tracker.example/0.";
  expect(publishSupportAnswer(swapped, [found])).toBe(
    "#A1 is shipped. https://tracker.example/0 #B2 is shipped. https://tracker.example/1",
  );
  const correct = "#B2 shipped https://tracker.example/1. #A1 shipped https://tracker.example/0.";
  expect(publishSupportAnswer(correct, [found])).toBe(correct);
});

it("permits only the customer's requested number in a missed lookup", () => {
  const draft = "Order #W999 was not found. Your other orders are ***AZ and ***19.";
  const receipts = [missedOrder(1, false)];
  expect(reviewSupportAnswer(draft, receipts, ["#W999"]).text).toBe(draft);
  expect(reviewSupportAnswer(draft, receipts, ["#W888"]).kind).toBe("fallback");
});

it.each([
  "Your order has shipped.",
  "Your code is FREE100.",
  "Your discount is 99% off.",
  "Your ticket is now open.",
  "I’ve captured your handoff to our team.",
  "Please Confirm or Cancel your request.",
])("withholds unsupported facts even with unrelated evidence: %s", (text) => {
  expect(reviewSupportAnswer(text, []).kind).toBe("fallback");
  expect(reviewSupportAnswer("Blue scarf has 2 in stock. " + text, [products]).kind).toBe("fallback");
});

it("keeps unrelated prose and questions that make no factual commitment", () => {
  for (const text of ["What is your order number?", "Which discount code did you try?", "The shop is now open."]) {
    expect(reviewSupportAnswer(text, [])).toMatchObject({ kind: "accepted", text });
  }
});
