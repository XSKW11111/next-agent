import { z } from "zod";

export const modelToolCallSchema = z.object({
  id: z.string().regex(/\S/),
  name: z.string().regex(/\S/),
  // Keep the original wire string even when argument validation fails at dispatch.
  arguments: z.string(),
});

export type ModelToolCall = z.infer<typeof modelToolCallSchema>;

export const assistantMessageSchema = z.object({
  role: z.literal("assistant"),
  content: z.string(),
  toolCalls: z.array(modelToolCallSchema),
  reasoningDetails: z.array(z.record(z.string(), z.unknown())).optional(),
});

export type AssistantMessage = z.infer<typeof assistantMessageSchema>;

export const modelMessageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("user"), content: z.string() }),
  z.object({ role: z.literal("runtime"), content: z.string() }),
  z.object({ role: z.literal("system"), content: z.string() }),
  assistantMessageSchema,
  z.object({ role: z.literal("tool"), toolCallId: z.string().min(1), content: z.string() }),
]);

export type ModelMessage = z.infer<typeof modelMessageSchema>;

export type ModelTool = {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
};

export type ModelRequest = {
  readonly previews?: readonly { toolCallId: string; data: string }[];
  readonly turnStart?: number;
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly ModelTool[];
  readonly signal?: AbortSignal;
  readonly requiredTool?: string;
  readonly continuation?: string;
};

export type ModelDecision = {
  readonly message: AssistantMessage;
  readonly usage?: {
    readonly prompt_tokens: number;
    readonly completion_tokens: number;
    readonly cost?: number;
    readonly prompt_tokens_details?: { readonly cached_tokens?: number } | null;
  };
  readonly metadata?: {
    readonly id?: string;
    readonly model?: string;
    readonly provider?: string;
    readonly finishReason?: string | null;
  };
};

export type Decide = (request: ModelRequest) => Promise<ModelDecision>;

export type Admission = {
  readonly sessionId: string;
  readonly requestId: string;
  readonly text: string;
} & (
  | { readonly lane: "next-turn" }
  | { readonly lane: "next-step"; readonly targetTurnId: string; readonly changeGoal?: boolean }
);

export type Operation = {
  readonly operationId: string;
  readonly call: ModelToolCall;
} & ({ readonly status: "pending" | "started" } | { readonly status: "done"; readonly result: string });
