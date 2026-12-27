import { z } from "zod";
import { agentPool } from "@/infra/agent-pool";
import { createSession } from "@/service/harness/store";
import { ownerForNewSession } from "../session-ownership";

export async function POST(request: Request) {
  const raw = await request.text();
  const body: unknown = raw.trim() === "" ? {} : await new Response(raw).json().catch(() => null);
  if (!z.strictObject({ timezone: z.string().optional() }).safeParse(body).success) {
    return Response.json({ code: "invalid" }, { status: 400 });
  }
  const id = crypto.randomUUID();
  const owner = ownerForNewSession(request, id);
  await createSession(agentPool(), id, owner.hash);
  const response = Response.json({ id });
  for (const cookie of owner.cookies) response.headers.append("set-cookie", cookie);
  return response;
}
