import { z } from "zod";
import type { ModelDecision, ModelRequest } from "./contracts";
import { parseArguments, documentId, readDocument } from "./documents";

export const handoffPrompt = "Simulate a support handoff for DEMO-1 with a USD 12 refund.";
export const comparePrompt =
  "Compare A and B on delivery time, cost and reviewers. Delegate the second review.";
export const replacePrompt = "Use C instead of B.";
export const summaryPrompt = "Summarize in one paragraph.";
export const verifyPrompt = "Ask the same C reviewer to verify its citation.";

function action(id: string, name: string, args: unknown): ModelDecision {
  return {
    message: { role: "assistant", content: "", toolCalls: [{ id, name, arguments: JSON.stringify(args) }] },
  };
}

function answer(content: string): ModelDecision {
  return { message: { role: "assistant", content, toolCalls: [] } };
}

function stage(document: string) {
  return {
    id: document,
    document,
    description: "Review " + document,
    criteria: ["Cite days, price and reviewer count"],
    dependsOn: [],
  };
}

function receipt(messages: ModelRequest["messages"], id: string) {
  const message = [...messages].reverse().find((entry) => entry.role === "tool" && entry.toolCallId === id);
  if (!message) return undefined;
  return z.object({ childId: z.uuid(), requestId: z.uuid() }).parse(parseArguments(message.content));
}

// A deterministic model fixture for the documented prompts. Requests and
// receipts still pass through the production scheduler, worker and DB.
export function recordedReview({ messages: all, turnStart = 1 }: ModelRequest): ModelDecision | undefined {
  const messages = all.slice(turnStart);
  const users = messages.filter((message) => message.role === "user");
  const latest = users.at(-1)?.content;
  const tools = messages.filter((message) => message.role === "tool");
  const system = all[0]?.content ?? "";
  const child = system.match(/independent reviewer of ([ABC]) only/);
  if (child) {
    const doc = documentId.parse(child[1]);
    if (!tools.length) return action("check-" + doc, "read_document", { document: doc });
    return answer(readDocument(doc).text);
  }
  const priorMessages = all.slice(0, turnStart);
  if (
    latest === summaryPrompt &&
    priorMessages.some((input) => input.role === "user" && input.content === comparePrompt)
  ) {
    return answer(
      [...priorMessages]
        .reverse()
        .find((message) => message.role === "assistant" && !message.toolCalls.length)?.content ??
        "No prior comparison.",
    );
  }
  if (latest === handoffPrompt || (users[0]?.content === handoffPrompt && latest === "Did it go through?")) {
    if (latest === handoffPrompt && messages.at(-1)?.role === "user")
      return action("demo-handoff", "request_handoff", { order: "DEMO-1", refundCents: 1200 });
    const result = z
      .object({ kind: z.literal("handoff.result"), outcome: z.string() })
      .safeParse(
        parseArguments(messages.filter((message) => message.role === "runtime").at(-1)?.content ?? ""),
      );
    return answer(
      result.success ? "Synthetic handoff: " + result.data.outcome + "." : "No handoff was confirmed.",
    );
  }
  const followUp = users.some((input) => input.content === verifyPrompt);
  if (followUp) {
    const prior = receipt(priorMessages, "assign-C");
    if (!prior) return answer("No C reviewer is available.");
    if (!tools.some((tool) => tool.toolCallId === "follow-plan"))
      return action("follow-plan", "update_plan", {
        action: "create",
        goal: verifyPrompt,
        stages: [stage("C")],
      });
    if (!receipt(messages, "recheck"))
      return action("recheck", "send_message", {
        childId: prior.childId,
        stageId: "C",
        message: "Check the citation again.",
      });
    return resolve(messages, "recheck", "C", 1);
  }
  if (!users.some((input) => input.content === comparePrompt)) return undefined;
  const other = users.some((input) => input.content === replacePrompt) ? "C" : "B";
  if (!tools.some((tool) => tool.toolCallId === "create"))
    return action("create", "update_plan", {
      action: "create",
      goal: comparePrompt,
      stages: [stage("A"), stage("B")],
    });
  if (!tools.some((tool) => tool.toolCallId === "source-A"))
    return action("source-A", "read_document", { document: "A" });
  if (!tools.some((tool) => tool.toolCallId === "done-A"))
    return action("done-A", "update_plan", {
      action: "complete",
      revision: 1,
      stageId: "A",
      evidence: ["source-A"],
    });
  if (other === "C" && !tools.some((tool) => tool.toolCallId === "revise"))
    return action("revise", "update_plan", {
      action: "revise",
      revision: 2,
      goal: "Compare A and C",
      stages: [stage("A"), stage("C")],
    });
  const delegation = "assign-" + other;
  if (!receipt(messages, delegation))
    return action(delegation, "run_agent", {
      task: "Read and cite " + other,
      document: other,
      stageId: other,
    });
  if (!tools.some((tool) => tool.toolCallId === "independent-" + other))
    return action("independent-" + other, "read_document", { document: "A" });
  return resolve(messages, delegation, other, other === "B" ? 2 : 3);
}

function resolve(
  messages: ModelRequest["messages"],
  id: string,
  doc: z.infer<typeof documentId>,
  revision: number,
) {
  const accepted = receipt(messages, id);
  if (!accepted) throw Error("No delegation receipt");
  const event = messages.find(
    (message) =>
      message.role === "runtime" &&
      z
        .object({ kind: z.literal("child.result"), requestId: z.literal(accepted.requestId) })
        .safeParse(parseArguments(message.content)).success,
  );
  if (!event) return action("wait-" + id, "wait_agent", { requestId: accepted.requestId });
  const result = z.object({ summary: z.string(), outcome: z.string() }).parse(parseArguments(event.content));
  if (result.outcome !== "completed")
    return action("gap-" + id, "update_plan", {
      action: "partial",
      revision,
      stageId: doc,
      evidence: [],
      gap: "Child unavailable",
    });
  if (!messages.some((message) => message.role === "tool" && message.toolCallId === "done-" + id)) {
    return action("done-" + id, "update_plan", {
      action: "complete",
      revision,
      stageId: doc,
      evidence: [id],
    });
  }
  if (id === "recheck") return answer("Verified: " + result.summary);
  return answer(readDocument("A").text + " " + result.summary);
}
