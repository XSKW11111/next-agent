import { z } from "zod";
import { approvalDecision } from "@/domain/approval";
import { agentPool } from "@/infra/agent-pool";
import { decideApproval } from "@/service/agents/pilot/approvals";
import { ownerHash } from "../../../session-ownership";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const owner = ownerHash(request, id);
  if (!z.uuid().safeParse(id).success || !owner) return new Response(null, { status: 404 });
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
    return new Response(null, { status: 415 });
  const body: unknown = await request.json().catch(() => null);
  const parsed = approvalDecision.safeParse(body);
  if (!parsed.success) return new Response(null, { status: 400 });
  const accepted = await decideApproval(agentPool(), owner, id, parsed.data);
  return new Response(null, { status: accepted ? 204 : 409 });
}
