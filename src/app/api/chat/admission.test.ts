import { expect, test, vi } from "vitest";
import { DELETE, GET, POST } from "./sessions/[id]/messages/route";
import { admit, replay } from "@/service/harness/store";

import { closeSession } from "@/service/harness/child-directory";
vi.mock("@/service/harness/child-directory", () => ({ closeSession: vi.fn() }));
vi.mock("@/infra/agent-pool", () => ({ agentPool: () => ({}) }));
vi.mock("@/service/harness/store", () => ({ admit: vi.fn(), replay: vi.fn() }));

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
  expect(replay).not.toHaveBeenCalled();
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
  vi.mocked(replay).mockResolvedValueOnce(undefined);
  expect((await GET(new Request(url + "?after=4", { headers: { cookie } }), context)).status).toBe(404);
  expect(replay).toHaveBeenCalledWith({}, expect.any(String), id, 4);
});

test("streams authorized progress from the requested cursor and releases on disconnect", async () => {
  vi.mocked(replay).mockResolvedValueOnce({
    events: [{ turnId, seq: 5, kind: "progress", text: "Reviewing" }],
    closed: false,
  });
  const request = new Request(url + "?after=4", { headers: { cookie, accept: "text/event-stream" } });
  const response = await GET(request, context);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const reader = response.body?.getReader();
  expect(new TextDecoder().decode((await reader?.read())?.value)).toBe(
    'id: 5\ndata: {"events":[{"turnId":"' + turnId + '","seq":5,"kind":"progress","text":"Reviewing"}]}\n\n',
  );
  await reader?.cancel();
});

test("only an authorized root session can close a family", async () => {
  expect((await DELETE(new Request(url, { method: "DELETE" }), context)).status).toBe(404);
  expect(closeSession).not.toHaveBeenCalled();
  vi.mocked(closeSession).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const request = new Request(url, { method: "DELETE", headers: { cookie } });
  expect((await DELETE(request, context)).status).toBe(404);
  expect((await DELETE(request, context)).status).toBe(204);
  expect(closeSession).toHaveBeenCalledWith({}, expect.stringMatching(/^[0-9a-f]{64}$/), id);
});

test.each(["hello\u0000", "hello\ud800"])("invalid database text fails before admission", async (text) => {
  const request = new Request(url, {
    method: "POST",
    headers: { cookie },
    body: JSON.stringify({ turnId, text }),
  });
  expect((await POST(request, context)).status).toBe(400);
});

test("a closed session ends the event stream and signals clients to stop resubscribing", async () => {
  vi.mocked(replay).mockResolvedValueOnce({ events: [], closed: true });
  const response = await GET(new Request(url, { headers: { cookie, accept: "text/event-stream" } }), context);
  expect(await response.text()).toContain('data: {"events":[],"closed":true}');
});
