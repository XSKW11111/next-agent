import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Decide, ModelRequest, ModelToolCall } from "../harness/contracts";
import { runSchema } from "../harness/state";
import { runStep } from "../harness/driver";
import { admit, createSession, events } from "../harness/store";
import { supportFixture } from "./support-fixture";
import { supportRuntime } from "../agents/support/runtime";
import { contactQuestion, invitation } from "../agents/support/intent";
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
  async function checkpoint() {
    const { rows } = await pool.query(
      "select id, state from agent_turns where session_id=$1 order by position desc limit 1",
      [sessionId],
    );
    return z.object({ id: z.uuid(), state: runSchema }).parse(rows[0]);
  }
  return { ask, execute, sessionId, checkpoint };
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
    ["What discounts are available?", "Early Risers is 10% off 08:00-10:00. Would you like to learn how to claim it?", invitation],
    ["I need a person.", "What is your billing email?", contactQuestion],
  ])("issues a server-owned question instead of authorizing an ambiguous model request for %s",
    async (customer, ambiguous, canonical) => {
      const { ask } = await conversation(async () => reply(ambiguous));
      expect(await ask(customer)).toBe(canonical);
    },
  );

  it("does not expose a private lookup for a handoff or dispatch a forged call after its receipt", async () => {
    const requests: ModelRequest[] = [];
    const { ask, execute } = await conversation(async (request) => {
      requests.push(request);
      if (requests.length === 1) return handoff();
      if (requests.length === 2) return reply("", [{
        id: "private", name: "lookup_order", arguments: JSON.stringify({ email: "person@example.com" }),
      }]);
      return reply("Your proposal is pending. Choose Confirm or Cancel.");
    });
    expect(await ask("I want a person. Contact me at person@example.com. The shipment needs help."))
      .toContain("Confirm");
    for (const request of requests) expect(request.tools.map((tool) => tool.name)).not.toContain("lookup_order");
    expect(requests[1]?.tools.map((tool) => tool.name)).not.toContain("capture_handoff");
    expect(execute.mock.calls.map(([name]) => name)).toEqual(["capture_handoff"]);
  });

  it("scopes mixed order lookups to the requested identity and record, including follow-ups", async () => {
    const requests: ModelRequest[] = [];
    const lookup = (email: string, order_number?: string) => ({
      id: crypto.randomUUID(), name: "lookup_order", arguments: JSON.stringify({ email, order_number }),
    });
    const customer = "jane.smith@example.com";
    const { ask, execute } = await conversation(async (request) => {
      requests.push(request);
      const latest = request.messages.at(-1);
      if (latest?.role === "user" && latest.content.includes("W002"))
        return reply("", [lookup("other@example.com", "W002"), lookup(customer), lookup(customer, "W003"),
          lookup(customer, "W002"), ...claim().message.toolCalls]);
      if (latest?.role === "user") return reply("", [lookup(customer, "W003")]);
      return reply("Done.");
    });
    expect(await ask("Where is order #W002? My email is jane.smith@example.com. Claim Early Risers."))
      .toContain("EARLY-");
    expect(requests[1]?.tools.map((tool) => tool.name)).not.toContain("lookup_order");
    expect(await ask("What about #W003?")).toContain("#W003");
    expect(execute.mock.calls.map(([name]) => name)).toEqual(["lookup_order", "claim_early_risers", "lookup_order"]);
    expect(execute.mock.calls[0]?.[1]).toEqual({ email: customer, order_number: "W002" });
  });

  it("requires a new idempotent check when the model repeats a previous turn's code", async () => {
    const requests: ModelRequest[] = [];
    let first = "";
    const { ask, execute } = await conversation(async (request) => {
      requests.push(request);
      const last = request.messages.at(-1);
      if (last?.role === "tool") {
        const { code } = z.object({ code: z.string() }).parse(JSON.parse(last.content));
        return reply("Use " + code + " for 10% off. The local claim window is 08:00-10:00.");
      }
      if (last?.role === "user" && first) return reply(first);
      return claim();
    });
    first = await ask("Claim Early Risers.");
    expect(await ask("Claim Early Risers again.")).toBe(first);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(5);
    expect(requests[2]?.messages.some((message) => message.role === "tool")).toBe(false);
    expect(requests[2]?.messages).toContainEqual({ role: "assistant", content: first, toolCalls: [] });
    expect(requests[2]?.messages[0]?.content).toContain("this turn");
    expect(requests[2]?.messages[0]?.content).toContain("reuses");
    expect(requests[3]?.messages.at(-1)?.content).toMatch(/previous turn.*claim_early_risers/i);
    expect(requests[3]?.tools.map((tool) => tool.name)).toContain("claim_early_risers");
    expect(requests[3]?.requiredTool).toBeUndefined();
  });

  it("fails closed when correction produces the same unverified draft without progress", async () => {
    const decide = vi.fn(async () => reply("Your code is EARLY-OLD12345."));
    const { ask, execute, checkpoint } = await conversation(decide);
    await expect(ask("Claim Early Risers.")).rejects.toThrow("No published reply");
    const { state } = await checkpoint();
    expect(state.failed).toBe(true);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    expect(state.history.at(-1)?.content).not.toContain("EARLY-OLD12345");
  });

  it("persists one scoped invitation independently of the model's wording", async () => {
    const offer = "Save 10% with Early Risers from 08:00-10:00 local time. Shall I claim it for you?";
    const { ask, execute, sessionId, checkpoint } = await conversation(async ({ messages }) => {
      const last = messages.at(-1);
      if (last?.content === "yes") return claim();
      if (last?.role === "user") return reply(offer);
      return reply("No claim.");
    });
    expect(await ask("What discounts are available?")).toBe(offer);
    const { id, state } = await checkpoint();
    expect(state.pendingAction).toEqual({
      kind: "support.claim_early_risers", id: expect.any(String), originTurnId: id, sessionId, goalVersion: 1,
    });
    expect(state.publication).toEqual({ kind: "accepted", reason: "validated" });
    expect(await ask("yes")).toContain("EARLY-");
    const claimed = await checkpoint();
    expect(claimed.state.pendingAction).toBeUndefined();
    expect(claimed.state.publication).toEqual({ kind: "fallback", reason: "unverified_receipt" });
    await ask("yes");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("does not treat an assistant question in an old checkpoint as a pending action", async () => {
    const { ask, execute, sessionId } = await conversation(async ({ messages }) => {
      if (messages.at(-1)?.content === "yes") return claim();
      return reply(invitation);
    });
    await ask("What discounts are available?");
    await pool.query("update agent_turns set state=state-'pendingAction' where session_id=$1", [sessionId]);
    await ask("yes");
    expect(execute).not.toHaveBeenCalled();
  });

  it("binds the next email to a single server-issued contact question", async () => {
    const question = "What email should the representative use?";
    const { ask, execute, checkpoint } = await conversation(async ({ messages }) => {
      const last = messages.at(-1);
      if (last?.content === "I need a person.") return reply(question);
      if (last?.role === "user") return handoff();
      return reply("Your proposal is pending. Please choose Confirm or Cancel.");
    });
    expect(await ask("I need a person.")).toBe(question);
    expect((await checkpoint()).state.pendingAction?.kind).toBe("support.handoff_contact");
    expect(await ask("person@example.com")).toBe("Your proposal is pending. Please choose Confirm or Cancel.");
    await ask("person@example.com");
    expect(execute).toHaveBeenCalledTimes(1);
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
    ["Claim Early Risers. I revoke my consent.", false],
    ["Claim Early Risers. On second thought, leave it.", false],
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
    const { ask, execute } = await conversation(async ({ tools }) => {
      if (++decisions === 1) return reply("", [...claim().message.toolCalls, ...claim().message.toolCalls]);
      if (decisions === 2) return claim();
      expect(tools).toEqual([]);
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
    "I want a person. Please cancel. buyer@example.com",
    "I need a person. Never contact me. buyer@example.com",
    "I want a person. I withdraw my request. Contact me at buyer@example.com.",
    "I want a person. On second thought, leave it. buyer@example.com",
    "My email is buyer@example.com. I want a person, but not anymore.",
    "My email is buyer@example.com. I want a person to help me, actually no.",
    "I need a human translation. buyer@example.com",
    "I need a person if the order fails. My email is buyer@example.com.",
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
    expect(requests[1]?.tools.map((tool) => tool.name)).toEqual(["search_products", "update_plan"]);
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
