import type { PoolClient } from "pg";
import { z } from "zod";
import type { ModelTool, Operation } from "./contracts";
import type { Observation } from "./extension";
import type { RunState } from "./state";
import type { Lease } from "./store";

export type ToolContext = {
  readonly db: PoolClient;
  readonly lease: Lease;
  readonly state: RunState;
  readonly operation: Operation;
};

type Role = "root" | "child";
type Policy =
  | { effect: "read" | "session"; approval: "none" | "required"; concurrency?: "serial" | "isolated" }
  | { effect: "external"; approval: "required"; concurrency?: "isolated" };

function reject(text: string): Observation {
  return { text, evidenceRefs: [] };
}

export function defineTool<Shape extends z.ZodRawShape>(
  definition: Policy & {
    name: string;
    description: string;
    roles: readonly Role[];
    input: z.ZodObject<Shape>;
    handler(input: z.output<z.ZodObject<Shape>>, context: ToolContext): Promise<Observation>;
  },
) {
  const { name, description, roles, input, handler, effect, approval, concurrency = "serial" } = definition;
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name))
    throw Error("Invalid tool name: " + name);
  const schema = input.strict();
  const model: ModelTool = { name, description, parameters: z.toJSONSchema(schema, { io: "input" }) };
  return {
    model,
    roles: [...roles],
    effect,
    approval,
    concurrency,
    async invoke(context: ToolContext) {
      let raw: unknown;
      try {
        raw = JSON.parse(context.operation.call.arguments);
      } catch (error) {
        if (error instanceof SyntaxError) return reject("invalid tool arguments");
        throw error;
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) return reject("invalid tool arguments");
      return handler(parsed.data, context);
    },
  };
}

export type RegisteredTool = ReturnType<typeof defineTool>;

export function buildRegistry(definitions: readonly RegisteredTool[]) {
  const tools = new Map<string, RegisteredTool>();
  for (const tool of definitions) {
    const { name } = tool.model;
    if (name === "update_plan") throw Error("Reserved tool: " + name);
    if (tools.has(name)) throw new Error(`Duplicate tool: ${name}`);
    tools.set(name, tool);
  }

  function authorized(name: string, role: Role, allowedNames: readonly string[]) {
    const tool = tools.get(name);
    if (!tool || !allowedNames.includes(name) || !tool.roles.includes(role)) return;
    if (tool.approval !== "none" || (tool.effect !== "read" && tool.effect !== "session")) return;
    if (tool.concurrency !== "serial" && tool.concurrency !== "isolated") return;
    return tool;
  }

  return {
    tools(role: Role, allowedNames: readonly string[]): ModelTool[] {
      const available: ModelTool[] = [];
      for (const name of tools.keys()) {
        const tool = authorized(name, role, allowedNames);
        if (tool) available.push(tool.model);
      }
      return available;
    },
    async execute(
      context: ToolContext,
      allowedNames: readonly string[],
      batchSize: number,
    ): Promise<Observation> {
      const { lease, operation } = context;
      const role = lease.session_id === lease.root_id ? "root" : "child";
      const tool = authorized(operation.call.name, role, allowedNames);
      if (!tool) return reject("tool not allowed");
      if (tool.concurrency === "isolated" && batchSize !== 1) {
        return reject(`${tool.model.name} must be an isolated decision`);
      }
      return tool.invoke(context);
    },
  };
}
