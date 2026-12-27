import { expect, test, vi } from "vitest";
import type { AgentConfig } from "@/infra/agent-config";
import { orderNumberSchema } from "../../../domain/order";
import { parse, type Parsed } from "../../../domain/parse";
import {
  sessionIdSchema,
  type Session,
  type SessionId,
  type UnmatchedOrderStreak,
} from "../../../domain/session";
import { parseTurn } from "../../../domain/turn";
import type { Proposal, SupportCase } from "../../../domain/handoff";
import { memoryLangSmithRunsPort } from "../../../infra/langsmith/langsmith-runs-port";
import { captureHandoff, type ProposalStore } from "../../../service/business/handoff/handoff";
import type { CatalogOrder, OrderCatalog, OrderStreakStore } from "../../../service/business/order/lookup-order";
import type { ProductSearchDependencies } from "../../../service/business/product/search-products";
import type { EarlyRisersCodeStore } from "../../../service/business/promotion/claim-early-risers";
import type { ScriptedModel, SupportMessage, SupportTurnDependencies } from "../../../service/agent/support-turn";
import { memoryToolCardStore } from "../../../service/tool/customer-tool-cards";
import type { MessageStore, SequenceUpdate, TurnMessage } from "../../../service/turn/message-store";
import { createTurnTracingSession } from "../../../service/turn/submit-traced-turn";
import { POST as createSession } from "./sessions/support-baseline";
import { GET as readMessages, POST as sendMessage } from "./sessions/[id]/messages/support-baseline";
import { POST as confirmProposal } from "./sessions/[id]/handoffs/[proposalId]/confirm/support-baseline";
import { POST as cancelProposal } from "./sessions/[id]/handoffs/[proposalId]/cancel/support-baseline";
import { installChatRuntime, type ChatRuntime, type SessionStore } from "./runtime";
import { ownerHash } from "./session-ownership";

const sessionId = "11111111-1111-4111-8111-111111111111";
const otherSessionId = "55555555-5555-4555-8555-555555555555";
const ownerCookie = `next-agent-owner-${sessionId}=${"a".repeat(64)}`;
const turnId = "22222222-2222-4222-8222-222222222222";
const proposalId = "33333333-3333-4333-8333-333333333333";

const openCase = {
  id: proposalId,
  contactEmail: "person@example.com",
  reason: "I need a person",
  orderNumber: "#AB12",
  status: "open" as const,
};

test("POST /api/chat/sessions returns 200 and a session id when Next passes two arguments", async () => {
  const runtime = chatRuntime([sessionId]);
  installChatRuntime(runtime);

  const response = await createSession(jsonRequest({}), undefined);

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ id: sessionId });
});

test("a new browser receives an HttpOnly owner cookie", async () => {
  const runtime = chatRuntime([sessionId]);
  const response = await createSession(new Request("http://localhost/chat", { method: "POST" }), undefined, runtime);
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()).toEqual([
    expect.stringMatching(/^next-agent-owner-11111111-1111-4111-8111-111111111111=[0-9a-f]{64}; Path=\/chat\/11111111-1111-4111-8111-111111111111; Max-Age=604800; HttpOnly; SameSite=Lax/),
    expect.stringMatching(/^next-agent-owner-11111111-1111-4111-8111-111111111111=[0-9a-f]{64}; Path=\/api\/chat\/sessions\/11111111-1111-4111-8111-111111111111; Max-Age=604800; HttpOnly; SameSite=Lax/),
  ]);
});

test("concurrent fresh tabs receive independent cookies for their sessions", async () => {
  const runtime = chatRuntime([sessionId, otherSessionId]);
  const [first, second] = await Promise.all([
    createSession(new Request("http://localhost/chat", { method: "POST" }), undefined, runtime),
    createSession(new Request("http://localhost/chat", { method: "POST" }), undefined, runtime),
  ]);
  const firstCookie = first.headers.get("set-cookie")?.split(";")[0];
  const secondCookie = second.headers.get("set-cookie")?.split(";")[0];
  expect(firstCookie).toBeDefined();
  expect(secondCookie).toBeDefined();
  const combined = `${firstCookie}; ${secondCookie}`;
  const firstId = (await first.json()).id;
  const secondId = (await second.json()).id;
  expect(firstId).not.toBe(secondId);
  expect((await readMessages(new Request("http://localhost/messages", { headers: { cookie: combined } }), sessionContext(firstId), runtime)).status).toBe(200);
  expect((await readMessages(new Request("http://localhost/messages", { headers: { cookie: combined } }), sessionContext(secondId), runtime)).status).toBe(200);
});

test("a session URL does not authorize a different browser to read or write", async () => {
  const runtime = await startedRuntime(replyModel({ count: 0 }, "Private reply"));
  const unauthorized = { cookie: `next-agent-owner-${sessionId}=${"b".repeat(64)}` };
  const history = await readMessages(
    new Request("http://localhost/messages", { headers: unauthorized }),
    sessionContext(sessionId),
    runtime,
  );
  const send = await sendMessage(
    new Request("http://localhost/messages", {
      method: "POST",
      headers: { ...unauthorized, "content-type": "application/json" },
      body: JSON.stringify({ turnId, text: "read their chat" }),
    }),
    sessionContext(sessionId),
    runtime,
  );
  const handoff = await confirmProposal(
    new Request("http://localhost/confirm", { method: "POST", headers: unauthorized }),
    handoffContext(sessionId, proposalId),
    runtime,
  );
  expect([history.status, send.status, handoff.status]).toEqual([404, 404, 404]);
  expect(ownerHash(new Request("http://localhost", { headers: unauthorized }), sessionId)).not.toBe(
    ownerHash(new Request("http://localhost", { headers: { cookie: ownerCookie } }), sessionId),
  );
});

test("POST /api/chat/sessions returns the id and stores the timezone", async () => {
  const runtime = chatRuntime([sessionId, otherSessionId]);

  const named = await createSession(jsonRequest({ timezone: " America/Chicago " }), undefined, runtime);
  const empty = await createSession(jsonRequest({ timezone: "" }), undefined, runtime);

  expect(named.status).toBe(200);
  expect(await named.json()).toEqual({ id: sessionId });
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual({ id: otherSessionId });
  expect(runtime.sessions.saved()).toEqual([
    {
      id: sessionId,
      localTimezone: { kind: "resolved", name: "America/Chicago" },
      unmatchedOrderStreak: 0,
    },
    {
      id: otherSessionId,
      localTimezone: { kind: "unresolved" },
      unmatchedOrderStreak: 0,
    },
  ]);
});

test("the same turn id and the same text returns the saved reply", async () => {
  const calls = { count: 0 };
  const runtime = await startedRuntime(replyModel(calls, "On the way."));

  const first = await sendMessage(
    jsonRequest({ turnId, text: "where is my order" }),
    sessionContext(sessionId),
    runtime,
  );
  const second = await sendMessage(
    jsonRequest({ turnId, text: "where is my order" }),
    sessionContext(sessionId),
    runtime,
  );

  expect(first.status).toBe(200);
  expect(await replyText(first)).toBe("On the way.");
  expect(second.status).toBe(200);
  expect(await replyText(second)).toBe("On the way.");
  expect(calls.count).toBe(1);
});

test("a send with terminal observations off still records LangSmith timings", async () => {
  const runtime = await startedRuntime(replyModel({ count: 0 }, "On the way."));
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    const response = await sendMessage(
      jsonRequest({ turnId, text: "where is my order" }),
      sessionContext(sessionId),
      runtime,
    );
    expect(response.status).toBe(200);
    expect(await replyText(response)).toBe("On the way.");
    expect(log).not.toHaveBeenCalled();
    const run = await runtime.testRuns.readRunTree([...runtime.testRuns.runs.keys()][0] ?? "");
    expect(run).toMatchObject({ extra: { stepTimingsMs: { "support-graph": expect.any(Number) } } });
  } finally {
    log.mockRestore();
  }
});

test("terminal observations include safe latency and trace metadata when enabled", async () => {
  const base = await startedRuntime(replyModel({ count: 0 }, "On the way."));
  const client = memoryLangSmithRunsPort();
  const runtime: ChatRuntime = {
    ...base,
    turnTracing: createTurnTracingSession({
      config: { apiKey: "test", project: "unit" },
      client: {
        ...client,
        async readRunTree() {
          throw new Error("remote run is not visible yet");
        },
      },
    }),
    terminalObservability: true,
  };
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    const response = await sendMessage(
      jsonRequest({ turnId, text: "where is my order" }),
      sessionContext(sessionId),
      runtime,
    );
    expect(response.status).toBe(200);
    expect(await replyText(response)).toBe("On the way.");
    const runId = [...client.runs.keys()][0];
    expect(client.runs.get(runId ?? "")?.extra).toMatchObject({
      sessionId,
      turnId,
      stepTimingsMs: {
      "insert-customer": expect.any(Number),
      "prior-context": expect.any(Number),
      "support-graph": expect.any(Number),
      "insert-assistant": expect.any(Number),
      },
    });
    const completed = log.mock.calls.filter(([line]) =>
      typeof line === "string" && line.includes('"event":"chat.turn.completed"'),
    );
    expect(completed).toHaveLength(1);
    const entry: unknown = JSON.parse(String(completed[0]?.[0]));
    expect(entry).toEqual({
      event: "chat.turn.completed",
      sessionId,
      turnId,
      outcome: "reply",
      serverLatencyMs: expect.any(Number),
      traceId: runId,
      stepTimingsMs: client.runs.get(runId ?? "")?.extra.stepTimingsMs,
    });
    expect(JSON.stringify(entry)).not.toContain("where is my order");
  } finally {
    log.mockRestore();
  }
});

test("nine product searches store one assistant reply and a retry does not run them again", async () => {
  const calls = { count: 0 };
  const model: ScriptedModel = {
    async complete(input) {
      calls.count += 1;
      if (input.messages.some((message) => message.role === "tool")) {
        return { text: "Nine products are listed." };
      }
      return {
        text: "Checking nine products.",
        toolCalls: Array.from({ length: 9 }, (_item, index) => ({
          id: `search-${index + 1}`,
          name: "search_products" as const,
          args: { mode: "list" as const },
        })),
      };
    },
  };
  const runtime = await startedRuntime(model, [], listingProducts());

  const first = await sendMessage(
    jsonRequest({ turnId, text: "list nine products" }),
    sessionContext(sessionId),
    runtime,
  );
  const second = await sendMessage(
    jsonRequest({ turnId, text: "list nine products" }),
    sessionContext(sessionId),
    runtime,
  );
  const read = await readMessages(new Request("http://localhost/messages", { headers: { cookie: ownerCookie } }), sessionContext(sessionId), runtime);

  expect(first.status).toBe(200);
  expect(await replyText(first)).toBe("Nine products are listed.");
  expect(second.status).toBe(200);
  expect(await replyText(second)).toBe("Nine products are listed.");
  expect(calls.count).toBe(2);
  expect(await read.json()).toEqual({
    messages: [
      customerRow(1, turnId, "list nine products"),
      assistantRow(2, turnId, "Nine products are listed."),
    ],
    proposals: [],
    toolCards: [],
  });
});

test("the same turn id with different text returns 409", async () => {
  const calls = { count: 0 };
  const runtime = await startedRuntime(replyModel(calls, "On the way."));
  await sendMessage(
    jsonRequest({ turnId, text: "where is my order" }),
    sessionContext(sessionId),
    runtime,
  );

  const conflict = await sendMessage(
    jsonRequest({ turnId, text: "cancel that" }),
    sessionContext(sessionId),
    runtime,
  );

  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ code: "rejected" });
  expect(calls.count).toBe(1);
  expect(runtime.messages.saved()).toEqual([
    customerRow(1, turnId, "where is my order"),
    assistantRow(2, turnId, "On the way."),
  ]);
});

test("a customer row with no assistant row returns 409 already_submitted", async () => {
  const calls = { count: 0 };
  const runtime = await startedRuntime(replyModel(calls, "On the way."));
  await runtime.messages.insert(customerRow(1, turnId, "where is my order"));

  const response = await sendMessage(
    jsonRequest({ turnId, text: "where is my order" }),
    sessionContext(sessionId),
    runtime,
  );

  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ code: "already_submitted" });
  expect(calls.count).toBe(0);
  expect(runtime.messages.saved()).toEqual([customerRow(1, turnId, "where is my order")]);
});

test("GET /api/chat/sessions/:id/messages returns the stored messages", async () => {
  const runtime = await startedRuntime(replyModel({ count: 0 }, "On the way."));
  await sendMessage(
    jsonRequest({ turnId, text: "where is my order" }),
    sessionContext(sessionId),
    runtime,
  );

  const response = await readMessages(new Request("http://localhost/messages", { headers: { cookie: ownerCookie } }), sessionContext(sessionId), runtime);

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    messages: [
      customerRow(1, turnId, "where is my order"),
      assistantRow(2, turnId, "On the way."),
    ],
    proposals: [],
    toolCards: [],
  });
});

test("a saved tool card survives a second read and a later turn has no tool role", async () => {
  const seen: SupportMessage[][] = [];
  const model: ScriptedModel = {
    async complete(input) {
      seen.push([...input.messages]);
      const latest = input.messages.at(-1);
      if (latest?.role === "tool") return { text: "Order #W002 is shipped." };
      if (latest?.role === "user" && latest.content === "thanks") return { text: "You are welcome." };
      return {
        text: "Looking it up.",
        toolCalls: [
          {
            id: "lookup-1",
            name: "lookup_order",
            args: { email: "ada@example.com", order_number: "W002" },
          },
        ],
      };
    },
  };
  const runtime = await startedRuntime(model, [shippedCatalogOrder()]);
  const card = {
    kind: "orders" as const,
    orders: [
      {
        orderNumber: "#W002",
        status: "shipped",
        trackingUrl: "https://track.example/1Z",
      },
    ],
  };

  const first = await sendMessage(
    jsonRequest({ turnId, text: "where is order W002" }),
    sessionContext(sessionId),
    runtime,
  );
  const replay = await sendMessage(
    jsonRequest({ turnId, text: "where is order W002" }),
    sessionContext(sessionId),
    runtime,
  );

  expect(first.status).toBe(200);
  expect(await replyText(first)).toBe("Order #W002 is shipped.");
  expect(await toolCardData(first)).toEqual([card]);
  expect(replay.status).toBe(200);
  expect(await toolCardData(replay)).toEqual([card]);
  expect(seen).toHaveLength(2);

  const listed = {
    messages: [
      customerRow(1, turnId, "where is order W002"),
      assistantRow(2, turnId, "Order #W002 is shipped."),
    ],
    proposals: [],
    toolCards: [{ turnId, cards: [card] }],
  };
  const read = await readMessages(new Request("http://localhost/messages", { headers: { cookie: ownerCookie } }), sessionContext(sessionId), runtime);
  const again = await readMessages(new Request("http://localhost/messages", { headers: { cookie: ownerCookie } }), sessionContext(sessionId), runtime);
  expect(await read.json()).toEqual(listed);
  expect(await again.json()).toEqual(listed);

  const laterTurnId = "44444444-4444-4444-8444-444444444444";
  await sendMessage(jsonRequest({ turnId: laterTurnId, text: "thanks" }), sessionContext(sessionId), runtime);

  expect(seen[2]).toEqual([
    { role: "user", content: "where is order W002" },
    { role: "assistant", content: "Order #W002 is shipped.", toolCalls: [] },
    { role: "user", content: "thanks" },
  ]);
});

test("a handoff turn streams the reply and the pending proposal", async () => {
  const runtime = await startedRuntime(replyModel({ count: 0 }, "A person can help."));
  captureHandoff(runtime.proposals, personInput());

  const response = await sendMessage(
    jsonRequest({ turnId, text: "I need a person" }),
    sessionContext(sessionId),
    runtime,
  );

  expect(response.status).toBe(200);
  expect(await replyText(response)).toBe("A person can help.");
  expect(await proposalData(response)).toEqual({
    decision: "pending",
    id: proposalId,
    sessionId,
    turnId,
    contactEmail: "person@example.com",
    reason: "I need a person",
    orderNumber: "#AB12",
  });
});

test("confirm creates the open case and a later cancel leaves it", async () => {
  const runtime = await startedRuntime(replyModel({ count: 0 }, "On the way."));
  captureHandoff(runtime.proposals, personInput());

  const confirmed = await confirmProposal(
    new Request("http://localhost/confirm", { method: "POST", headers: { cookie: ownerCookie } }),
    handoffContext(sessionId, proposalId),
    runtime,
  );
  const later = await cancelProposal(
    new Request("http://localhost/cancel", { method: "POST", headers: { cookie: ownerCookie } }),
    handoffContext(sessionId, proposalId),
    runtime,
  );

  expect(confirmed.status).toBe(200);
  expect(await confirmed.json()).toEqual({ decision: "confirmed", supportCase: openCase });
  expect(later.status).toBe(200);
  expect(await later.json()).toEqual({ decision: "confirmed", supportCase: openCase });
  expect(runtime.proposals.cases()).toEqual([openCase]);
});

test("cancel creates no case and a later confirm leaves that decision", async () => {
  const runtime = await startedRuntime(replyModel({ count: 0 }, "On the way."));
  captureHandoff(runtime.proposals, personInput());

  const cancelled = await cancelProposal(
    new Request("http://localhost/cancel", { method: "POST", headers: { cookie: ownerCookie } }),
    handoffContext(sessionId, proposalId),
    runtime,
  );
  const later = await confirmProposal(
    new Request("http://localhost/confirm", { method: "POST", headers: { cookie: ownerCookie } }),
    handoffContext(sessionId, proposalId),
    runtime,
  );

  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toEqual({ decision: "cancelled" });
  expect(later.status).toBe(200);
  expect(await later.json()).toEqual({ decision: "cancelled" });
  expect(runtime.proposals.cases()).toEqual([]);
});

async function replyText(response: Response): Promise<string> {
  const events = await streamEvents(response.clone());
  return events
    .filter((event) => event.type === "text-delta")
    .map((event) => event.delta ?? "")
    .join("");
}

async function proposalData(response: Response): Promise<unknown> {
  const events = await streamEvents(response.clone());
  return events.find((event) => event.type === "data-proposal")?.data;
}

async function toolCardData(response: Response): Promise<unknown> {
  const events = await streamEvents(response.clone());
  return events.find((event) => event.type === "data-tool-cards")?.data;
}

async function streamEvents(response: Response): Promise<Array<{ type: string; delta?: string; data?: unknown }>> {
  const body = await response.text();
  const events: Array<{ type: string; delta?: string; data?: unknown }> = [];
  for (const line of body.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice("data: ".length);
    if (payload === "[DONE]") continue;
    const parsed: unknown = JSON.parse(payload);
    if (typeof parsed !== "object" || parsed === null || !("type" in parsed)) continue;
    if (typeof parsed.type !== "string") continue;
    events.push({
      type: parsed.type,
      ...("delta" in parsed && typeof parsed.delta === "string" ? { delta: parsed.delta } : {}),
      ...("data" in parsed ? { data: parsed.data } : {}),
    });
  }
  return events;
}

function jsonRequest(body: unknown): Request {
  return new Request("http://localhost/chat", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: ownerCookie },
    body: JSON.stringify(body),
  });
}

function sessionContext(id: string) {
  return { params: Promise.resolve({ id }) };
}

function handoffContext(id: string, proposal: string) {
  return { params: Promise.resolve({ id, proposalId: proposal }) };
}

async function startedRuntime(
  model: ScriptedModel,
  orders: readonly CatalogOrder[] = [],
  products?: ProductSearchDependencies,
): Promise<TestRuntime> {
  const runtime = chatRuntime([sessionId], model, orders, products);
  const created = await createSession(jsonRequest({}), undefined, runtime);
  expect(created.status).toBe(200);
  return runtime;
}

type TestRuntime = ChatRuntime & {
  testRuns: ReturnType<typeof memoryLangSmithRunsPort>;
  sessions: SessionStore & { saved(): readonly Session[] };
  messages: MessageStore & { saved(): readonly TurnMessage[] };
  proposals: ProposalStore & { cases(): SupportCase[] };
};

function chatRuntime(
  ids: readonly string[],
  model: ScriptedModel = replyModel({ count: 0 }, "On the way."),
  orders: readonly CatalogOrder[] = [],
  products?: ProductSearchDependencies,
): TestRuntime {
  const remaining = [...ids];
  const proposals = fakeProposalStore();
  const testRuns = memoryLangSmithRunsPort();
  return {
    config: testConfig,
    sessions: memorySessions(),
    messages: memoryMessages(),
    proposals,
    toolCards: memoryToolCardStore(),
    model,
    testRuns,
    turnTracing: createTurnTracingSession({ config: { apiKey: "test", project: "unit" }, client: testRuns }),
    terminalObservability: false,
    dependencies: dependencies(proposals, orders, products),
    newSessionId() {
      const id = remaining.shift();
      if (id === undefined) throw new Error("test fixture ran out of session ids");
      return id;
    },
  };
}

function replyModel(calls: { count: number }, text: string): ScriptedModel {
  return {
    async complete() {
      calls.count += 1;
      return { text };
    },
  };
}

function personInput() {
  return {
    proposalId,
    sessionId,
    turnId,
    contactEmail: " Person@Example.com ",
    reason: "  I need a person  ",
    orderNumber: "ab12",
  };
}

function customerRow(sequence: number, id: string, content: string): TurnMessage {
  return messageRow(sequence, id, "customer", content);
}

function assistantRow(sequence: number, id: string, content: string): TurnMessage {
  return messageRow(sequence, id, "assistant", content);
}

function messageRow(sequence: number, id: string, role: TurnMessage["role"], content: string): TurnMessage {
  const turn = parseTurn({ id, sessionId, text: content });
  if (!turn.ok) throw new Error("test fixture did not parse");
  return {
    sessionId: turn.value.sessionId,
    turnId: turn.value.id,
    role,
    content,
    sequence,
  };
}

function memorySessions(): SessionStore & { saved(): readonly Session[] } {
  const sessions = new Map<string, { session: Session; ownerHash: string }>();
  return {
    async save(session, hash) {
      sessions.set(session.id, { session, ownerHash: hash });
    },
    async findOwned(id, hash) {
      const stored = sessions.get(id);
      return stored?.ownerHash === hash ? stored.session : undefined;
    },
    saved() {
      return [...sessions.values()].map((stored) => stored.session);
    },
  };
}

function memoryMessages(): MessageStore & { saved(): readonly TurnMessage[] } {
  const stored: TurnMessage[] = [];
  const next = new Map<SessionId, number>();
  return {
    async messagesForSession(session) {
      return stored.filter((message) => message.sessionId === session);
    },
    async messagesForTurn(session, turn) {
      return stored.filter((message) => message.sessionId === session && message.turnId === turn);
    },
    async readNextSequence(session) {
      return next.get(session) ?? 1;
    },
    async conditionalUpdate(session, expected): Promise<SequenceUpdate> {
      const current = next.get(session) ?? 1;
      if (current !== expected) return { kind: "unchanged" };
      next.set(session, expected + 1);
      return { kind: "updated", sequence: expected };
    },
    async insert(message) {
      stored.push(message);
    },
    saved() {
      return stored;
    },
  };
}

function fakeProposalStore(): ProposalStore & { cases(): SupportCase[] } {
  const proposals = new Map<string, Proposal>();
  const proposalIdByTurn = new Map<string, string>();
  const cases = new Map<string, SupportCase>();
  return {
    listProposals(session) {
      return [...proposals.values()].filter((proposal) => proposal.sessionId === session);
    },
    findProposalForTurn(session, turn) {
      const id = proposalIdByTurn.get(`${session}\0${turn}`);
      if (id === undefined) return undefined;
      return proposals.get(id);
    },
    findProposal(id) {
      return proposals.get(id);
    },
    saveProposal(proposal) {
      proposals.set(proposal.id, proposal);
      proposalIdByTurn.set(`${proposal.sessionId}\0${proposal.turnId}`, proposal.id);
    },
    findCase(id) {
      return cases.get(id);
    },
    saveCase(supportCase) {
      cases.set(supportCase.id, supportCase);
    },
    cases() {
      return [...cases.values()];
    },
  };
}

function shippedCatalogOrder(): CatalogOrder {
  return {
    orderNumber: parsed(parse(orderNumberSchema, "W002")),
    status: "shipped",
    trackingNumber: "1Z",
  };
}

function listingProducts(): ProductSearchDependencies {
  return {
    catalog: {
      async matchProducts() {
        return [];
      },
      async listProducts() {
        return [];
      },
    },
    embedder: {
      async embed() {
        return [];
      },
    },
  };
}

function dependencies(
  proposals: ProposalStore,
  orders: readonly CatalogOrder[] = [],
  products: ProductSearchDependencies = {
    catalog: {
      async matchProducts() {
        throw new Error("search was not part of this turn");
      },
      async listProducts() {
        throw new Error("search was not part of this turn");
      },
    },
    embedder: {
      async embed() {
        throw new Error("search was not part of this turn");
      },
    },
  },
): SupportTurnDependencies {
  return {
    orders: {
      catalog: {
        async listOrdersForEmail(email) {
          if (orders.length === 0 || email !== "ada@example.com") return { kind: "ready", orders: [] };
          return { kind: "ready", orders };
        },
      } satisfies OrderCatalog,
      streaks: {
        async read() {
          return { kind: "ready", streak: 0 satisfies UnmatchedOrderStreak };
        },
        async write() {
          return { kind: "ready" };
        },
      } satisfies OrderStreakStore,
    },
    products,
    promotion: {
      session: {
        id: parsed(parse(sessionIdSchema, sessionId)),
        localTimezone: { kind: "unresolved" },
        unmatchedOrderStreak: 0,
      } satisfies Session,
      now: new Date("2026-10-08T00:00:00.000Z"),
      store: {
        async insertOrReuse() {
          throw new Error("claim was not part of this turn");
        },
      } satisfies EarlyRisersCodeStore,
    },
    handoff: {
      store: proposals,
      turnId,
      proposalId,
    },
  };
}

function parsed<T>(result: Parsed<T>): T {
  if (!result.ok) throw new Error("test fixture did not parse");
  return result.value;
}

const testConfig: AgentConfig = {
  openRouterApiKey: "test-key",
  model: "openai/gpt-4o",
  supabaseUrl: "https://example.supabase.co",
  supabaseServiceRoleKey: "test-service-role",
  productMatchThreshold: 0.3,
  maxProductCandidates: 5,
  maxToolRounds: 6,
  contextWindowTokens: 128000,
  contextHardTokens: 120000,
  debugToolDetails: false,
};
