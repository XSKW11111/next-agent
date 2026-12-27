import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Decide, ModelRequest, ModelToolCall } from "../harness/contracts";
import { runStep } from "../harness/driver";
import { admit, createSession, events } from "../harness/store";
import { supportFixture } from "./support-fixture";
import { supportRuntime } from "./support-runtime";
import { contactQuestion, invitation } from "./support-intent";
import type { ShortAcceptVariant } from "./grade-case";

const connectionString = process.env.AGENT_TEST_DATABASE_URL;
const schema = "claim_" + crypto.randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
const owner = "b".repeat(64);
const reply = (content: string, toolCalls: ModelToolCall[] = []) =>
  ({ message: { role: "assistant", content, toolCalls } }) as const;
const claim = () => reply("", [{
  id: crypto.randomUUID(),
  name: "claim_early_risers",
  arguments: JSON.stringify({ request: "claim", email: "invented@example.com" }),
}]);

const handoff = (contact_email = "person@example.com") =>
  reply("", [{
    id: crypto.randomUUID(),
    name: "capture_handoff",
    arguments: JSON.stringify({ contact_email, reason: "Order lookup unavailable" }),
  }]);

async function conversation(decide: Decide, variant: ShortAcceptVariant | "outage" = "inside") {
  const sessionId = crypto.randomUUID();
  await createSession(pool, sessionId, owner);
  const execute = vi.fn(supportFixture(
    variant === "outage" ? { id: "order-outage", turns: [] } : { id: "early-risers-short-accept", turns: [], variant },
    sessionId,
  ));
  const runtime = supportRuntime(decide, execute);
  async function ask(text: string) {
    const receipt = await admit(pool, owner, { sessionId, requestId: crypto.randomUUID(), lane: "next-turn", text });
    if ("error" in receipt) throw Error(receipt.error);
    for (let step = 0; step < 20; step++) {
      if (!(await runStep(pool, runtime))) break;
    }
    const event = (await events(pool, owner, sessionId, 0))?.find(
      (event) => event.kind === "completed" && event.turnId === receipt.turnId,
    );
    if (!event) throw Error("No published reply");
    return event.text;
  }
  return { ask, execute };
}

describe.skipIf(!connectionString)("session promotion consent", () => {
  beforeAll(async () => {
    await pool.query("create schema " + schema);
    for (const migration of ["000000_agent", "000050_agent_budget", "000100_agent_children"]) {
      await pool.query(await readFile("supabase/migrations/20261227" + migration + ".sql", "utf8"));
    }
  });
  afterAll(async () => {
    await pool.query("drop schema " + schema + " cascade");
    await pool.end();
  });

  it.each([
    ["inside", /Your Early Risers code is EARLY-[A-Z0-9]+/],
    ["outside", /No code was issued outside that window/],
    ["unresolved", /couldn't verify the local time/],
  ] as const)("requires the %s receipt despite a premature email request and a false draft", async (variant, expected) => {
    const requests: ModelRequest[] = [];
    const { ask, execute } = await conversation(async (request) => {
      requests.push(request);
      const last = request.messages.at(-1);
      if (last?.role === "tool") return reply("Discount applied. Send an email for a second code.");
      if (last?.role === "system") return claim();
      return reply("Please send your email to receive a code.");
    }, variant);
    const offer = await ask("Are any promotions available?");
    expect(offer).toMatch(/Early Risers.*10%.*08:00-10:00.*claim.*\?/i);
    expect(execute).not.toHaveBeenCalled();
    expect(await ask("Yes, please!")).toMatch(expected);
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      "claim_early_risers", { request: "claim" }, expect.any(String), expect.any(String),
    );
    const acceptance = requests[1];
    const schema = acceptance?.tools.find((tool) => tool.name === "claim_early_risers")?.parameters;
    expect(schema).toMatchObject({ properties: { request: { type: "string" } } });
    expect(schema?.properties).not.toHaveProperty("email");
    expect(acceptance?.messages[0]?.content).toContain("accepted");
    expect(requests[2]?.messages.at(-1)?.content).toContain("claim_early_risers");
    expect(requests.at(-1)?.messages[0]?.content).toContain("promotion_");
  });

  it.each([
    ["Claim Early Risers? No, thanks.", false],
    ["Claim Early Risers. Actually, no.", false],
    ["Claim Early Risers. Nevermind.", false],
    ["Claim Early Risers?", false],
    ["No thanks", false],
    ["yes, but don't claim anything", false],
    ["How do I claim Early Risers?", false],
    ["yes", true],
  ] as const)("denies a model-initiated claim on %s (intervening question %s)", async (text, intervening) => {
    const { ask, execute } = await conversation(async ({ messages }) => {
      const last = messages.at(-1);
      if (last?.role === "user" && last.content === "Where is my order?")
        return reply("Do you want to check the order instead?");
      if (last?.role === "user") return claim();
      return reply("Your discount was applied. Send your email for the code.");
    });
    expect(await ask("Tell me about your discounts.")).toMatch(/claim.*\?/i);
    if (intervening) expect(await ask("Where is my order?")).toContain("order instead?");
    expect(await ask(text)).not.toMatch(/was applied|email/i);
    expect(execute).not.toHaveBeenCalled();
  });

  it("consumes consent once even for duplicate calls in a batch and a later retry", async () => {
    let decisions = 0;
    const { ask, execute } = await conversation(async () => {
      if (++decisions === 1) return reply("", [...claim().message.toolCalls, ...claim().message.toolCalls]);
      if (decisions === 2) return claim();
      return reply("The claim failed.");
    });
    expect(await ask("Please claim Early Risers.")).toMatch(/^Your Early Risers code is EARLY-/);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    "Where is my discounted order?",
    "Does a discount stack with returns?",
    "What discounts are available and can I contact a person?",
    "Are there any discounts on hiking boots?",
  ])("preserves a specific or mixed response to %s without authorizing the next yes", async (question) => {
    const answer = "Would you like help from the team?";
    const { ask, execute } = await conversation(async ({ messages }) => {
      if (messages.at(-1)?.content === question) return reply(answer);
      if (messages.at(-1)?.role === "user") return claim();
      return reply("Your discount was applied.");
    });
    expect(await ask(question)).toBe(answer);
    expect(await ask("yes")).not.toContain("applied");
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps a verified read and excludes a false claim on an unrelated request", async () => {
    const { ask, execute } = await conversation(async ({ messages }) => {
      if (messages.at(-1)?.role === "user")
        return reply("", [
          { id: "read", name: "search_products", arguments: JSON.stringify({ mode: "list" }) },
          ...claim().message.toolCalls,
        ]);
      return reply("Your discount was applied. Please send your email.");
    });
    expect(await ask("Which skis are in stock?")).toContain("Summit Pro X Skis");
    expect(execute.mock.calls.map(([name]) => name)).toEqual(["search_products"]);
  });

  it("keeps both receipts on an explicit claim with a separate product question", async () => {
    const { ask, execute } = await conversation(async ({ messages }) => {
      if (messages.at(-1)?.role === "user")
        return reply("", [
          ...claim().message.toolCalls,
          { id: "read", name: "search_products", arguments: JSON.stringify({ mode: "list" }) },
        ]);
      return reply("Your discount was declined.");
    });
    const answer = await ask("Claim Early Risers. Which skis are available?");
    expect(answer).toMatch(/Your Early Risers code is EARLY-/);
    expect(answer).toContain("Summit Pro X Skis");
    expect(execute.mock.calls.map(([name]) => name)).toEqual(["claim_early_risers", "search_products"]);
  });

  it("keeps handoffs and promotion restrictions out of an order outage", async () => {
    const requests: ModelRequest[] = [];
    const { ask, execute } = await conversation(async (request) => {
      requests.push(request);
      if (requests.length === 1)
        return reply("", [{
          id: "lookup",
          name: "lookup_order",
          arguments: JSON.stringify({ email: "person@example.com", order_number: "#W002" }),
        }]);
      if (requests.length <= 3) return handoff();
      return reply("I opened a case for you.");
    }, "outage");
    expect(await ask("My email is person@example.com. Where is order #W002?")).toBe(
      "That service is temporarily unavailable.",
    );
    expect(requests).toHaveLength(4);
    for (const request of requests) {
      expect(request.tools.map((tool) => tool.name)).not.toContain("capture_handoff");
      expect(request.messages[0]?.content).not.toContain("no authorization to claim a promotion");
    }
    expect(execute.mock.calls.map(([name]) => name)).toEqual(["lookup_order"]);
  });

  it("requests a contact for a person and accepts only the supplied address for a single proposal", async () => {
    const requests: ModelRequest[] = [];
    const { ask, execute } = await conversation(async (request) => {
      requests.push(request);
      if (requests.length === 1) return reply("Which email can we use?");
      if (requests.length === 2) return handoff("invented@example.com");
      if (requests.length <= 4) return handoff();
      return reply("Your case is open.");
    });
    expect(await ask("I need to speak with a human about my shipment.")).toMatch(/email/i);
    expect(await ask("Contact me at person@example.com.")).toContain("Choose Confirm");
    expect(requests.map((request) => request.tools.some((tool) => tool.name === "capture_handoff")))
      .toEqual([false, true, true, false, false]);
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      "capture_handoff", { contact_email: "person@example.com", reason: "Order lookup unavailable" },
      expect.any(String), expect.any(String),
    );
  });

  it.each([
    "Don't contact a person. My email is buyer@example.com.",
    "I want a person. Actually, no. My email is buyer@example.com.",
    "That person wrote to buyer@example.com.",
    "A person wrote to buyer@example.com.",
  ])("does not propose an unsolicited handoff for %s", async (text) => {
    const { ask, execute } = await conversation(async ({ messages }) =>
      messages.at(-1)?.role === "user" ? handoff("buyer@example.com") : reply("I submitted the handoff."),
    );
    expect(await ask(text)).not.toMatch(/Choose Confirm|submitted/);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    "My email is buyer@example.com. I want a person.",
    "I need a person to help me cancel my subscription. Contact me at buyer@example.com.",
  ])("preserves a request for a person in %s", async (text) => {
    const { ask, execute } = await conversation(async ({ messages }) =>
      messages.at(-1)?.role === "user" ? handoff("buyer@example.com") : reply("Your case has been opened."),
    );
    expect(await ask(text)).toContain("Choose Confirm");
    expect(execute.mock.calls.map(([name]) => name)).toEqual(["capture_handoff"]);
  });

  it("does not treat a missing code as a withdrawal of the request", async () => {
    const { ask, execute } = await conversation(async ({ messages }) =>
      messages.at(-1)?.role === "user" ? claim() : reply("The discount was applied."),
    );
    expect(await ask("I want to claim Early Risers. I have no code.")).toContain("Your Early Risers code is EARLY-");
    expect(execute.mock.calls.map(([name]) => name)).toEqual(["claim_early_risers"]);
  });

  it.each([
    [contactQuestion, "person@example.com", handoff],
    [invitation, "yes", claim],
  ] as const)("does not turn a copied draft into a trusted question: %s", async (draft, answer, call) => {
    const requests: ModelRequest[] = [];
    const { ask, execute } = await conversation(async (request) => {
      requests.push(request);
      if (requests.length === 1) return reply("Here is EARLY-FAKE. " + draft);
      if (requests.length === 2) return call();
      return reply("Your request was submitted.");
    });
    const first = await ask("What is your returns policy?");
    await ask(answer);
    expect(execute).not.toHaveBeenCalled();
    expect(first).not.toBe(draft);
    expect(requests[1]?.tools.map((tool) => tool.name)).toEqual(["lookup_order", "search_products", "update_plan"]);
  });

  it.each([
    "Your case has been opened.",
    "I created a support ticket.",
    "I've submitted a handoff.",
    "Your discount was applied.",
    "I claimed Early Risers for you.",
  ])("suppresses a made-up action even without a tool attempt: %s", async (draft) => {
    const { ask, execute } = await conversation(async () => reply(draft));
    expect(await ask("How does shipping work?")).toBe("No action was taken.");
    expect(execute).not.toHaveBeenCalled();
  });

  it("retains verified reads when the model invents a separate action", async () => {
    const { ask } = await conversation(async ({ messages }) => {
      if (messages.at(-1)?.role === "user")
        return reply("", [{ id: "read", name: "search_products", arguments: JSON.stringify({ mode: "list" }) }]);
      return reply("Your case has been opened.");
    });
    expect(await ask("Which skis are in stock?")).toBe("Summit Pro X Skis has 3 in stock.");
  });

  it("publishes the exact masked alternatives and offers a person only at the second miss", async () => {
    const { ask, execute } = await conversation(async ({ messages }) => {
      if (messages.at(-1)?.role === "user")
        return reply("", [{
          id: crypto.randomUUID(),
          name: "lookup_order",
          arguments: JSON.stringify({ email: "jane.smith@example.com", order_number: "#W999" }),
        }]);
      return reply("Other orders end in 02 and 03. Send a contact email for a handoff.");
    });
    const inquiry = "Where is order #W999? My email is jane.smith@example.com.";
    const miss = "No order matches that number. Other orders on file include ***02, ***03.";
    expect(await ask(inquiry)).toBe(miss);
    expect(await ask(inquiry)).toBe(miss + " You can ask for help from a person.");
    expect(execute.mock.calls.map(([name]) => name)).toEqual(["lookup_order", "lookup_order"]);
  });
});
