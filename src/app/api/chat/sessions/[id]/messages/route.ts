import { z } from "zod";
import { agentPool } from "@/infra/agent-pool";
import { admit, events } from "@/service/harness/store";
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
  const batch = await events(agentPool(), owner, id, after.data);
  if (batch === undefined) return missing();
  return Response.json({ events: batch }, { headers: { "cache-control": "private, no-store" } });
}
