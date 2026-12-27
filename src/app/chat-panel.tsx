"use client";

import { useChat } from "@ai-sdk/react";
import { ApprovalControls } from "./approval-controls";
import { replayBatch, submission, transcript, type ChatEvent } from "./chat-events";
import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import type { Proposal } from "../domain/handoff";
import type { CustomerToolCard } from "../service/tool/customer-tool-cards";
import { ChatCard } from "./chat/chat-card";
import { ChatComposer } from "./chat/chat-composer";
import { ChatHeading } from "./chat/chat-heading";
import { ChatShell } from "./chat/chat-shell";
import { ChatTranscript } from "./chat/chat-transcript";
import { sendAllowed } from "./chat/send-allowed";
import type { ChatMessage } from "./history-messages";

const HandoffCard = dynamic(() => import("./handoff-card").then((mod) => mod.HandoffCard), { ssr: false });
const ToolCards = dynamic(() => import("./tool-cards").then((mod) => mod.ToolCards), { ssr: false });

export function ChatPanel({ sessionId }: { sessionId: string }) {
  return <ChatThread key={sessionId} sessionId={sessionId} />;
}

function ChatThread({ sessionId }: { sessionId: string }) {
  const endpoint = `/api/chat/sessions/${sessionId}/messages`;
  const { messages, setMessages } = useChat<ChatMessage>({ id: sessionId });
  const [approvals, setApprovals] = useState<ReturnType<typeof transcript>["approvals"]>(new Map());
  const [active, setActive] = useState<string>();
  const [input, setInput] = useState("");
  const [ready, setReady] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [changeGoal, setChangeGoal] = useState(false);
  const pending = useRef<ReturnType<typeof submission> | undefined>(undefined);
  const [steer, setSteer] = useState<string>();
  const canSend = sendAllowed({
    failed: false,
    restoreHistory: true,
    historyReady: ready,
    status: sending ? "submitted" : "ready",
  });

  useEffect(() => {
    let stream: EventSource;
    let timer: ReturnType<typeof setTimeout>;
    let received: readonly ChatEvent[] = [];
    let stopped = false;
    function unavailable() {
      stopped = true;
      stream.close();
      clearTimeout(timer);
      setReady(false);
      setError("Session unavailable. Start a new session.");
    }
    function connect() {
      if (stopped) return;
      stream = new EventSource(`${endpoint}?after=${received.at(-1)?.seq ?? 0}`);
      function reconnect() {
        if (stopped) return;
        const terminal = stream.readyState === EventSource.CLOSED;
        if (terminal) {
          unavailable();
          return;
        }
        stream.close();
        setReady(false);
        setError("Reconnecting to the session…");
        timer = setTimeout(connect, 1000);
      }
      stream.onerror = reconnect;
      stream.onmessage = (event) => {
        try {
          if (stopped) return;
          const { history: next, closed } = replayBatch(received, JSON.parse(event.data));
          if (next.length !== received.length) {
            const view = transcript(next);
            setMessages(view.messages);
            setApprovals(view.approvals);
            setActive(view.active);
          }
          received = next;
          if (closed) {
            unavailable();
            return;
          }
          setReady(true);
          setError((current) => (current === "Reconnecting to the session…" ? "" : current));
        } catch {
          reconnect();
        }
      };
    }
    connect();
    return () => {
      stopped = true;
      stream.close();
      clearTimeout(timer);
    };
  }, [endpoint, setMessages]);

  async function submit() {
    const text = input.trim();
    if (!canSend || !text) return;
    pending.current = submission(pending.current, text, steer, steer ? changeGoal : undefined);
    setSending(true);
    setError("");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pending.current),
      });
      if (response.status === 404) {
        setReady(false);
        setError("Session unavailable. Start a new session.");
        return;
      }
      if (response.status === 409) {
        if (!steer) {
          setReady(false);
          setError("Session closed. Start a new session.");
          return;
        }
        pending.current = undefined;
        setError("That turn closed. Send your message as a new turn.");
        setSteer(undefined);
        return;
      }
      if (!response.ok) throw new Error("Admission failed");
      pending.current = undefined;
      setInput((current) => (current === input ? "" : current));
      setSteer(undefined);
    } catch {
      setError("Could not confirm delivery. Check the transcript before resending.");
    } finally {
      setSending(false);
    }
  }

  return (
    <ChatLayout
      approvals={approvals}
      messages={messages}
      sessionId={sessionId}
      canSend={canSend}
      input={input}
      onInput={setInput}
      onSubmit={() => void submit()}
      notice={error}
      active={active}
      steer={steer}
      onSteer={(target) => {
        setSteer(target);
        setChangeGoal(false);
      }}
      changeGoal={changeGoal}
      onChangeGoal={setChangeGoal}
    />
  );
}

function ChatLayout({
  notice,
  active,
  steer,
  onSteer,
  changeGoal,
  onChangeGoal,
  messages,
  approvals,
  sessionId,
  canSend,
  input = "",
  onInput,
  onSubmit,
}: {
  changeGoal: boolean;
  onChangeGoal: (value: boolean) => void;
  notice: string;
  active: string | undefined;
  steer: string | undefined;
  onSteer: (target: string | undefined) => void;
  messages: readonly ChatMessage[];
  approvals: ReturnType<typeof transcript>["approvals"];
  sessionId: string;
  canSend: boolean;
  input?: string;
  onInput?: (value: string) => void;
  onSubmit?: () => void;
}) {
  return (
    <ChatShell>
      <ChatCard>
        <ChatHeading />
        <ChatTranscript>
          {messages.length === 0 ? (
            <p className="text-sm text-muted">Ask to compare documents A, B and C.</p>
          ) : null}
          {messages.map((message) => {
            const approval = approvals.get(message.id);
            const cards = toolCardsOf(message);
            const proposal = proposalOf(message);
            const align = message.role === "user" ? "end" : "start";
            return (
              <div key={message.id} className="flex w-full flex-col gap-2">
                <Bubble align={align} variant={align === "end" ? "default" : "outline"}>
                  <BubbleContent className="whitespace-pre-wrap">
                    <span className="sr-only">{align === "end" ? "You" : "Assistant"}: </span>
                    {textFrom(message)}
                  </BubbleContent>
                </Bubble>
                {approval && canSend && <ApprovalControls sessionId={sessionId} card={approval} />}
                {cards === undefined ? null : (
                  <div className="w-full max-w-[80%] self-start">
                    <ToolCards cards={cards} />
                  </div>
                )}
                {proposal === undefined ? null : (
                  <div className="w-full max-w-[80%] self-start">
                    <HandoffCard
                      key={`${proposal.id}:${proposal.decision}`}
                      proposal={proposal}
                      sessionId={sessionId}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </ChatTranscript>
        {notice && <p role="status">{notice}</p>}
        {(active || steer) && (
          <label>
            <input
              type="checkbox"
              checked={steer !== undefined}
              onChange={(event) => onSteer(event.target.checked ? active : undefined)}
            />
            Apply to the current turn
          </label>
        )}
        {steer && (
          <label>
            <input
              type="checkbox"
              checked={changeGoal}
              onChange={(event) => onChangeGoal(event.target.checked)}
            />
            Change the goal and cancel outstanding assignments
          </label>
        )}
        <ChatComposer input={input} canSend={canSend} onInput={onInput} onSubmit={onSubmit} />
      </ChatCard>
    </ChatShell>
  );
}

function proposalOf(message: ChatMessage): Proposal | undefined {
  const part = message.parts.find((candidate) => candidate.type === "data-proposal");
  if (part === undefined || part.type !== "data-proposal") return undefined;
  return part.data;
}

function toolCardsOf(message: ChatMessage): CustomerToolCard[] | undefined {
  const part = message.parts.find((candidate) => candidate.type === "data-tool-cards");
  if (part === undefined || part.type !== "data-tool-cards") return undefined;
  return part.data;
}

function textFrom(message: ChatMessage): string {
  return message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
}
