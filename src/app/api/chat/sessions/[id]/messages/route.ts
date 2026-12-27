import { z } from "zod";
import { agentPool } from "@/infra/agent-pool";
import { closeSession } from "@/service/harness/child-directory";
import { admit, replay } from "@/service/harness/store";
import { ownerHash } from "../../../session-ownership";

const message = z.strictObject({
  turnId: z.uuid(),
  text: z
    .string()
    .trim()
    .min(1)
    .regex(/^[^\u0000\uD800-\uDFFF]+$/u),
});
const steering = message.extend({ targetTurnId: z.uuid(), changeGoal: z.boolean().optional() });
const submission = z.union([message, steering]);

type Context = { params: Promise<{ id: string }> };

function missing() {
  return Response.json({ code: "missing" }, { status: 404 });
}

function invalid() {
  return Response.json({ code: "invalid" }, { status: 400 });
}

export async function POST(request: Request, context: Context) {
  const { id } = await context.params;
  if (!z.uuid().safeParse(id).success) return invalid();
  const owner = ownerHash(request, id);
  if (!owner) return missing();
  const body: unknown = await request.json().catch(() => null);
  const parsed = submission.safeParse(body);
  if (!parsed.success) return invalid();
  const input = parsed.data;
  const common = { sessionId: id, requestId: input.turnId, text: input.text };
  const result = await admit(
    agentPool(),
    owner,
    "targetTurnId" in input
      ? {
          ...common,
          lane: "next-step",
          targetTurnId: input.targetTurnId,
          changeGoal: input.changeGoal ?? false,
        }
      : { ...common, lane: "next-turn" },
  );
  if ("error" in result) {
    if (result.error === "denied") return missing();
    return Response.json({ code: result.error }, { status: 409 });
  }
  return Response.json(result, { status: 202 });
}

export async function GET(request: Request, context: Context) {
  const { id } = await context.params;
  if (!z.uuid().safeParse(id).success) return invalid();
  const owner = ownerHash(request, id);
  if (!owner) return missing();
  const cursor = new URL(request.url).searchParams.get("after") ?? "0";
  const after = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative()).safeParse(cursor);
  if (!after.success) return invalid();
  const batch = await replay(agentPool(), owner, id, after.data);
  if (batch === undefined) return missing();
  if (request.headers.get("accept") === "text/event-stream") {
    let position = after.data;
    let first = true;
    let stopped = false;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const current = first ? batch : await replay(agentPool(), owner, id, position);
        first = false;
        if (stopped || request.signal.aborted || !current) {
          if (!stopped) controller.close();
          return;
        }
        position = current.events.at(-1)?.seq ?? position;
        controller.enqueue(
          encoder.encode(
            `id: ${position}\ndata: ${JSON.stringify(current.closed ? current : { events: current.events })}\n\n`,
          ),
        );
        if (current.closed) {
          controller.close();
          return;
        }
        if (current.events.length < 200) await new Promise((resolve) => setTimeout(resolve, 750));
      },
      cancel() {
        stopped = true;
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "private, no-store",
        "x-accel-buffering": "no",
      },
    });
  }
  return Response.json(batch, { headers: { "cache-control": "private, no-store" } });
}

export async function DELETE(request: Request, context: Context) {
  const { id } = await context.params;
  if (!z.uuid().safeParse(id).success) return invalid();
  const owner = ownerHash(request, id);
  if (!owner || !(await closeSession(agentPool(), owner, id))) return missing();
  return new Response(null, { status: 204 });
}
