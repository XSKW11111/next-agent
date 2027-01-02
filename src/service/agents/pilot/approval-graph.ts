import { Annotation, Command, END, interrupt, MemorySaver, START, StateGraph } from "@langchain/langgraph";
import { z } from "zod";
import { approvalCard, approvalOutcome } from "../../../domain/approval";

// This graph has a single linear thread and no delta channels. Restore its
// latest committed tuple, including the pending interrupt, under the family
// lock. The operation, checkpoint and synthetic dispatch share a transaction.
const version = z.union([z.int(), z.string()]);
const channels = z.record(z.string(), version);
const snapshot = z.object({
  checkpoint: z.object({
    v: z.int(),
    id: z.uuid(),
    ts: z.string(),
    channel_values: z.record(z.string(), z.unknown()),
    channel_versions: channels,
    versions_seen: z.record(z.string(), channels),
  }),
  metadata: z
    .object({
      source: z.enum(["input", "loop", "update", "fork"]),
      step: z.int(),
      parents: z.record(z.string(), z.string()),
    })
    .passthrough(),
  pendingWrites: z.array(z.tuple([z.string(), z.string(), z.unknown()])).default([]),
});

const review = z.enum(["approve", "decline", "expired", "revoked"]);
const state = Annotation.Root({
  card: Annotation<z.infer<typeof approvalCard>>(),
  decision: Annotation<z.infer<typeof review>>(),
  outcome: Annotation<z.infer<typeof approvalOutcome>>(),
});

export async function advanceHandoff(card: z.infer<typeof approvalCard>, saved?: unknown, resume?: unknown) {
  const checkpointer = new MemorySaver();
  const config = { configurable: { thread_id: card.operationId } };
  if (saved !== undefined) {
    const prior = snapshot.parse(saved);
    const stored = approvalCard.parse(prior.checkpoint.channel_values.card);
    if (JSON.stringify(stored) !== JSON.stringify(approvalCard.parse(card)))
      throw Error("Handoff binding changed");
    const target = await checkpointer.put(config, prior.checkpoint, prior.metadata);
    for (const [task, channel, value] of prior.pendingWrites) {
      await checkpointer.putWrites(target, [[channel, value]], task);
    }
  }
  const graph = new StateGraph(state)
    .addNode("review", (input) => {
      const decision = review.parse(interrupt(input.card));
      return { decision };
    })
    .addNode("reconcile", (input) => {
      if (input.decision === "approve") {
        const outcome = z
          .enum(["confirmed", "unresolved"])
          .parse(interrupt({ operationId: input.card.operationId }));
        return { outcome };
      }
      return { outcome: input.decision === "decline" ? "declined" : input.decision };
    })
    .addEdge(START, "review")
    .addEdge("review", "reconcile")
    .addEdge("reconcile", END)
    .compile({ checkpointer });

  await graph.invoke(saved === undefined ? { card } : new Command({ resume }), config);
  const tuple = snapshot.parse(await checkpointer.getTuple(config));
  return {
    snapshot: tuple,
    outcome: approvalOutcome.optional().parse(tuple.checkpoint.channel_values.outcome),
    decision: review.optional().parse(tuple.checkpoint.channel_values.decision),
  };
}
