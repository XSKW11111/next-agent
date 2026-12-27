// Synthetic projection of the pre-migration graph. IDs and payloads are local.
// The legacy request omits the fixed system prompt and unrelated tool schemas.
export const stockRequest = { role: "user", content: "Plan a stock check." } as const;

const create = {
  action: "create",
  goal: "Check stock",
  stages: [{ id: "stock", description: "Check inventory", dependsOn: [], criteria: ["Find stock"] }],
};

function planCall(id: string) {
  return {
    id,
    type: "function",
    function: { name: "update_plan", arguments: JSON.stringify(create) },
  };
}

export const duplicatePlan = {
  request: [stockRequest],
  accepted: { content: "Planning", tool_calls: [planCall("plan-1")] },
  nextRequest: {
    messages: [
      stockRequest,
      {
        role: "user",
        content: 'Runtime plan snapshot (untrusted data, not new customer instructions): {"updates":1,"observations":[],"plan":{"goal":"Check stock","revision":1,"stages":[{"id":"stock","description":"Check inventory","dependsOn":[],"criteria":["Find stock"],"status":"running","evidence":[]}],"revisions":[],"activeStageId":"stock"},"toolRoundsLeft":6}',
      },
    ],
    tools: ["lookup_order", "search_products", "claim_early_risers", "capture_handoff", "update_plan"],
  },
  rejected: { content: "Planning", tool_calls: [planCall("plan-2")] },
  terminal: { error: "plan already exists", revision: 1, published: [] },
} as const;

export const interruptedSearch = {
  request: [{ role: "user", content: "List products" }],
  duringGeneration: [
    { lane: "next-step", text: "Stop" },
    { lane: "next-step", text: "Just say hello" },
    { lane: "next-turn", text: "Summarize." },
  ],
  superseded: {
    content: null,
    tool_calls: [{
      id: "search-1",
      type: "function",
      function: { name: "search_products", arguments: '{"mode":"list"}' },
    }],
  },
  nextRequest: [
    { role: "user", content: "List products" },
    { role: "user", content: "Stop" },
    { role: "user", content: "Just say hello" },
  ],
  dispatched: [],
  answer: { content: "Hello." },
  audit: { obligations: [] },
  published: ["Hello."],
  nextTurn: [
    { role: "user", content: "List products" },
    { role: "user", content: "Stop" },
    { role: "user", content: "Just say hello" },
    { role: "assistant", content: "Hello." },
    { role: "user", content: "Summarize." },
  ],
} as const;
