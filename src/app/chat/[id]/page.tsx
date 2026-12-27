import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { sessionIdSchema } from "@/domain/session";
import { agentPool } from "@/infra/agent-pool";
import { ownsSession } from "@/service/harness/store";
import { ownerHash } from "@/app/api/chat/session-ownership";
import { ChatPanel } from "@/app/chat-panel";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = sessionIdSchema.safeParse(id);
  const cookieHeader = (await cookies()).toString();
  const owner = ownerHash(new Request("http://localhost", { headers: { cookie: cookieHeader } }), id);
  if (!parsed.success || owner === undefined || !(await ownsSession(agentPool(), owner, parsed.data))) {
    redirect("/");
  }
  return <ChatPanel sessionId={parsed.data} />;
}
