import { useEffect, useState } from "react";
import type { z } from "zod";
import type { approvalCard, approvalDecision } from "../domain/approval";
import { Button } from "@/components/ui/button";

export function ApprovalControls({
  card,
  sessionId,
}: {
  card: z.infer<typeof approvalCard>;
  sessionId: string;
}) {
  const [status, setStatus] = useState("pending");
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), Math.max(0, Date.parse(card.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [card.expiresAt]);
  async function submit(decision: z.infer<typeof approvalDecision>["decision"]) {
    setStatus("sending");
    try {
      const answer = await fetch(`/api/chat/sessions/${sessionId}/approvals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...card, decision }),
      });
      setStatus(answer.ok ? "saved" : "stale");
    } catch {
      setStatus("uncertain");
    }
  }
  if (status === "saved") return <p role="status">Decision saved. Waiting for the receipt.</p>;
  if (status === "stale")
    return <p role="status">This request is no longer available. Check the latest messages.</p>;
  if (expired) return <p role="status">Approval window ended. A new request requires a fresh decision.</p>;
  return (
    <div className="flex flex-wrap gap-2">
      <Button disabled={status === "sending"} onClick={() => void submit("approve")}>
        Approve simulation
      </Button>
      <Button variant="outline" disabled={status === "sending"} onClick={() => void submit("decline")}>
        Decline
      </Button>
      {status === "uncertain" && (
        <p role="status">Delivery uncertain. Check the transcript before retrying.</p>
      )}
    </div>
  );
}
