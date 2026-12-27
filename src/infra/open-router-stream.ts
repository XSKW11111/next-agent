import { z } from "zod";

const deltaSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
  usage: z.unknown().optional(),
  error: z.never().optional(),
  choices: z.array(z.object({
    index: z.literal(0).optional(),
    finish_reason: z.string().nullish(),
    delta: z.object({
      content: z.string().nullish(),
      reasoning_details: z.array(z.record(z.string(), z.unknown())).nullish(),
      tool_calls: z.array(z.object({
        index: z.int().nonnegative(),
        id: z.string().nullish(),
        type: z.literal("function").optional(),
        function: z.object({
          name: z.string().nullish(),
          arguments: z.string().nullish(),
        }).optional(),
      })).nullish(),
    }),
  })).max(1),
});

async function* events(body: ReadableStream<Uint8Array>) {
  let pending = "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const blocks = pending.split(/\r?\n\r?\n/);
      pending = blocks.pop() ?? "";
      for (const block of blocks) {
        const payload = block.split(/\r?\n/)
          .filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart())
          .join("\n");
        if (payload) yield payload;
      }
    }
  } finally {
    await reader.cancel();
  }
}

export async function readDecisionStream(body: ReadableStream<Uint8Array>): Promise<unknown> {
  const calls = new Map<number, { id: string; function: { name: string; arguments: string } }>();
  const details: Record<string, unknown>[] = [];
  const metadata: Record<string, unknown> = {};
  let content = "";
  let finishReason: string | undefined;
  for await (const payload of events(body)) {
    if (payload === "[DONE]") {
      if (!finishReason) throw new Error("Incomplete OpenRouter stream");
      const toolCalls = [];
      for (let index = 0; index < calls.size; index++) {
        const call = calls.get(index);
        if (!call) throw new Error("Invalid OpenRouter call index");
        toolCalls.push(call);
      }
      return {
        ...metadata,
        choices: [{
          finish_reason: finishReason,
          message: {
            content,
            tool_calls: toolCalls,
            ...(details.length && { reasoning_details: details }),
          },
        }],
      };
    }
    const raw: unknown = JSON.parse(payload);
    const parsed = deltaSchema.safeParse(raw);
    if (!parsed.success) throw new Error("Invalid OpenRouter stream");
    const { choices, ...fields } = parsed.data;
    Object.assign(metadata, fields);
    const [choice] = choices;
    if (!choice) continue;
    if (finishReason) throw new Error("Unexpected delta after finish");
    finishReason = choice.finish_reason ?? undefined;
    content += choice.delta.content ?? "";
    details.push(...(choice.delta.reasoning_details ?? []));
    for (const fragment of choice.delta.tool_calls ?? []) {
      const call = calls.get(fragment.index) ?? { id: "", function: { name: "", arguments: "" } };
      call.id += fragment.id ?? "";
      call.function.name += fragment.function?.name ?? "";
      call.function.arguments += fragment.function?.arguments ?? "";
      calls.set(fragment.index, call);
    }
  }
  throw new Error("Incomplete OpenRouter stream");
}
