import { expect, test, vi } from "vitest";
import { GET, POST } from "./sessions/[id]/messages/route";
import { admit, events } from "@/service/harness/store";

vi.mock("@/infra/agent-pool", () => ({ agentPool: () => ({}) }));
vi.mock("@/service/harness/store", () => ({ admit: vi.fn(), events: vi.fn() }));

const id = "11111111-1111-4111-8111-111111111111";
const turnId = "22222222-2222-4222-8222-222222222222";
const context = { params: Promise.resolve({ id }) };
const cookie = "next-agent-owner-" + id + "=" + "b".repeat(64);
const url = "http://localhost/api/chat/sessions/" + id + "/messages";

test("the browser cannot supply ownership or read without the session cookie", async () => {
  expect((await GET(new Request(url), context)).status).toBe(404);
  const request = new Request(url, {
    method: "POST",
    headers: { cookie },
    body: JSON.stringify({ turnId, text: "hello", ownerId: id }),
  });
  expect((await POST(request, context)).status).toBe(400);
  expect(admit).not.toHaveBeenCalled();
  expect(events).not.toHaveBeenCalled();
});

test("acceptance returns without waiting for a model response", async () => {
  vi.mocked(admit).mockResolvedValueOnce({ turnId, seq: 1 });
  const request = new Request(url, {
    method: "POST",
    headers: { cookie },
    body: JSON.stringify({ turnId, text: "hello" }),
  });
  const response = await POST(request, context);
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ turnId, seq: 1 });
  expect(admit).toHaveBeenCalledWith({}, expect.stringMatching(/^[a-f0-9]{64}$/), {
    sessionId: id,
    requestId: turnId,
    text: "hello",
    lane: "next-turn",
  });
});

test("replay checks the owner before returning public events", async () => {
  vi.mocked(events).mockResolvedValueOnce(undefined);
  expect((await GET(new Request(url + "?after=4", { headers: { cookie } }), context)).status).toBe(404);
  expect(events).toHaveBeenCalledWith({}, expect.any(String), id, 4);
});

test.each(["hello\u0000", "hello\ud800"])("invalid database text fails before admission", async (text) => {
  const request = new Request(url, {
    method: "POST",
    headers: { cookie },
    body: JSON.stringify({ turnId, text }),
  });
  expect((await POST(request, context)).status).toBe(400);
});
