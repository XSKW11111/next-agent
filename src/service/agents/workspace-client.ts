import { isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import type { ModelTool, Operation } from "../harness/contracts";
import { digest, type Scope, type Workspace } from "./workspace-grants";

const revision = z.string().regex(/^[a-f0-9]{64}$/);
const path = z.string().min(1).max(1024);
const page = { complete: z.boolean(), nextCursor: z.string().optional(), reason: z.string().optional(), guidance: z.string().optional() };
const file = { path, revision };
const preview = z.strictObject({
  mimeType: z.literal("image/jpeg"),
  data: z.base64().max(700000),
});
const dimension = z.int().positive().max(100000);
const results = new Map<string, z.ZodType>([
  ["glob", z.strictObject({ ...page, entries: z.array(z.strictObject({ path, type: z.enum(["file", "directory"]) })) })],
  ["grep", z.strictObject({ ...page, matches: z.array(z.strictObject({
    ...file, lines: z.array(z.strictObject({ line: z.int().positive(), preview: z.string() })),
  })) })],
  ["read_file", z.strictObject({
    ...page, ...file, content: z.string(), startLine: z.int().positive(), endLine: z.int().nonnegative(),
  })],
  ["read_image", z.strictObject({
    ...file, width: dimension, height: dimension, previewWidth: dimension, previewHeight: dimension,
    scaled: z.boolean(), image: preview,
  })],
  ["write_file", z.strictObject(file)],
  ["edit_file", z.strictObject(file)],
]);

const failure = z.strictObject({ error: z.string().regex(/^[a-z_]{1,64}$/) });
const envelope = z.object({
  content: z.tuple([z.object({ type: z.literal("text"), text: z.string().max(32768) })]).rest(
    preview.extend({ type: z.literal("image") }),
  ).refine((parts) => parts.length <= 2),
  isError: z.boolean(),
});

export async function execute(
  policy: Workspace,
  grant: Scope,
  operation: Operation,
  catalog: readonly ModelTool[],
  signal: AbortSignal,
  expiresAt: number,
  current: () => Promise<boolean>,
) {
  const { name } = operation.call;
  const schema = results.get(name);
  if (!schema || !grant.tools.some((tool) => tool === name)) return { error: "denied" };
  const tools = name === "edit_file" ? [name, "read_file"] : [name];
  const schemas = Object.fromEntries(catalog.filter((tool) => tools.includes(tool.name)).map((tool) => {
    const parameters = { ...tool.parameters };
    delete parameters.$schema;
    return [tool.name, parameters];
  }));
  const config = {
    root: policy.root, state: policy.state, stateDev: policy.stateDev, stateIno: policy.stateIno, dev: policy.dev, ino: policy.ino,
    scope: grant.path, binding: grant.binding, tools, schemas,
    operations: policy.operations, cooperativeWrites: policy.cooperativeWrites,
    operationId: operation.operationId, expiresAt,
  };
  const client = new Client({ name: "local-workspace", version: "1" });
  const transport = new StdioClientTransport({
    command: policy.python,
    args: ["-I", "-B", resolve("scripts/workspace_mcp/server.py")],
    env: { WORKSPACE_MCP: JSON.stringify(config) },
    stderr: "ignore",
  });
  const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), timeout: 15000 };
  let dispatched = false;
  try {
    await client.connect(transport, options);
    const list = await client.listTools({}, options);
    if (list.nextCursor || list.tools.length !== tools.length || tools.some((expected, index) =>
        list.tools[index]?.name !== expected || !isDeepStrictEqual(list.tools[index]?.inputSchema, schemas[expected])))
      throw Error("Unexpected workspace catalog");
    if (!await current()) return { error: "denied" };
    dispatched = true;
    const result = envelope.parse(await client.callTool({
      name, arguments: JSON.parse(operation.call.arguments),
    }, undefined, options));
    const raw: unknown = JSON.parse(result.content[0].text);
    if (result.isError) return failure.parse(raw);
    const media = result.content[1];
    if (Boolean(media) !== (name === "read_image")) throw Error("Unexpected preview");
    return z.record(z.string(), z.unknown()).parse(schema.parse(media ? {
      ...z.record(z.string(), z.unknown()).parse(raw), image: { mimeType: media.mimeType, data: media.data },
    } : raw));
  } catch {
    console.error({ event: "workspace.mcp.failed", operationId: operation.operationId, dispatched });
    return { error: dispatched && ["write_file", "edit_file"].includes(name) ? "outcome_unknown" : "workspace_unavailable" };
  } finally {
    await client.close();
  }
}

export function actorBinding(grant: Scope, turn: string, goal: number) {
  return digest([grant, turn, goal]);
}
