import { z } from "zod";
import { approvalCard, approvalResult, description } from "../domain/approval";
import type { ChatMessage } from "./history-messages";

const batch = z.object({
  closed: z.boolean().default(false),
  events: z.array(
    z.object({
      seq: z.int().positive(),
      turnId: z.string().min(1),
      kind: z.enum(["input", "progress", "completed", "failed", "approval", "dispatch", "resolution"]),
      text: z.string(),
    }),
  ),
});

export type ChatEvent = z.infer<typeof batch>["events"][number];

export function replayBatch(history: readonly ChatEvent[], body: unknown) {
  const parsed = batch.parse(body);
  return { history: mergeEvents(history, parsed.events), closed: parsed.closed };
}
export function appendEvents(history: readonly ChatEvent[], body: unknown) {
  return replayBatch(history, body).history;
}
function mergeEvents(history: readonly ChatEvent[], events: readonly ChatEvent[]) {
  const next = [...history];
  for (const event of events) {
    const cursor = next.at(-1)?.seq ?? 0;
    if (event.seq <= cursor) continue;
    if (event.seq !== cursor + 1) throw new Error("Event sequence gap");
    next.push(event);
  }
  return next;
}

export function transcript(history: readonly ChatEvent[]) {
  const approvals = new Map<string, z.infer<typeof approvalCard>>();
  const pending = new Set<string>();
  const progress = new Map<string, number>();
  const messages: ChatMessage[] = [];
  const resolved = new Set<string>();
  const dispatched = new Set<string>();
  for (const event of history) {
    if (event.kind === "input") pending.add(event.turnId);
    if (event.kind === "progress") progress.set(event.turnId, event.seq);
    if (event.kind === "completed" || event.kind === "failed") {
      pending.delete(event.turnId);
      progress.delete(event.turnId);
    }
    if (event.kind === "dispatch") dispatched.add(approvalCard.parse(JSON.parse(event.text)).operationId);
    if (event.kind === "resolution") resolved.add(approvalResult.parse(JSON.parse(event.text)).operationId);
  }
  for (const event of history) {
    if (event.kind === "progress" && progress.get(event.turnId) !== event.seq) continue;
    let text = event.text;
    if (event.kind === "dispatch") {
      const card = approvalCard.parse(JSON.parse(text));
      if (resolved.has(card.operationId)) continue;
      text = description(card) + " — approved. Checking the simulated receipt.";
    }
    if (event.kind === "approval") {
      const card = approvalCard.parse(JSON.parse(text));
      if (resolved.has(card.operationId) || dispatched.has(card.operationId)) continue;
      text = description(card) + ". No real funds will move. Expires " + card.expiresAt + ".";
      if (pending.has(event.turnId)) approvals.set(String(event.seq), card);
    }
    if (event.kind === "resolution") {
      const result = approvalResult.parse(JSON.parse(text));
      text =
        description(result) +
        " — " +
        (result.outcome === "unresolved"
          ? "unresolved. Manual review required. Do not retry."
          : result.outcome + ".");
    }
    messages.push({
      id: String(event.seq),
      role: event.kind === "input" ? "user" : "assistant",
      parts: [{ type: "text", text }],
    });
  }
  return { messages, approvals, active: pending.values().next().value };
}

type Submission = {
  readonly turnId: string;
  readonly text: string;
  readonly changeGoal?: boolean;
  readonly targetTurnId: string | undefined;
};

export function submission(
  previous: Submission | undefined,
  text: string,
  targetTurnId: string | undefined,
  changeGoal?: boolean,
) {
  if (previous?.text === text && previous.targetTurnId === targetTurnId && previous.changeGoal === changeGoal)
    return previous;
  return { turnId: crypto.randomUUID(), text, targetTurnId, changeGoal };
}
