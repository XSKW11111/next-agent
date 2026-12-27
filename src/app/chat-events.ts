import { z } from "zod";
import type { ChatMessage } from "./history-messages";

const batch = z.object({
  closed: z.boolean().default(false),
  events: z.array(
    z.object({
      seq: z.int().positive(),
      turnId: z.string().min(1),
      kind: z.enum(["input", "progress", "completed", "failed"]),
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
  const pending = new Set<string>();
  const progress = new Map<string, number>();
  const messages: ChatMessage[] = [];
  for (const event of history) {
    if (event.kind === "input") pending.add(event.turnId);
    if (event.kind === "progress") progress.set(event.turnId, event.seq);
    if (event.kind === "completed" || event.kind === "failed") {
      pending.delete(event.turnId);
      progress.delete(event.turnId);
    }
  }
  for (const event of history) {
    if (event.kind === "progress" && progress.get(event.turnId) !== event.seq) continue;
    messages.push({
      id: String(event.seq),
      role: event.kind === "input" ? "user" : "assistant",
      parts: [{ type: "text", text: event.text }],
    });
  }
  return { messages, active: pending.values().next().value };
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
