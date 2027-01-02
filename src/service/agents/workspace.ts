import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Operation } from "../harness/contracts";
import type { Lease } from "../harness/store";
import { defineReadTool, type RegisteredTool, type ToolContext } from "../harness/tool-registry";
import { actorBinding, execute } from "./workspace-client";
import { authorize, digest, names, relative, type Scope, type Workspace } from "./workspace-grants";

const path = relative.refine((value) => value.length > 0);
const cursor = z.string().min(1).max(512).optional();
const pattern = z.string().min(1).max(256);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const payload = z.string().max(65536);
const lookup = { path: relative.optional(), pattern, cursor };
const catalog = [
  {
    name: "glob", description: "List files by glob, e.g. **/*.ts. Omit path for granted directory. Depth 1 lists direct entries.",
    input: z.strictObject({ ...lookup, type: z.enum(["file", "directory", "both"]).optional(), maxDepth: z.number().int().positive().max(64).optional() }),
  },
  {
    name: "grep", description: "Search UTF-8 text by regular expression. Optional include is a file glob. Read nearby lines with read_file.",
    input: z.strictObject({ ...lookup, include: pattern.optional() }),
  },
  {
    name: "read_file", description: "Read UTF-8 text and revision. Offset is a 1-based line. To continue use nextCursor as cursor without offset.",
    input: z.strictObject({ path, offset: z.number().int().positive().max(2147483647).optional(), limit: z.number().int().positive().max(2147483647).optional(), cursor }),
  },
  {
    name: "read_image", description: "Inspect a bounded image preview and its dimensions.",
    input: z.strictObject({ path }),
  },
  {
    name: "write_file", description: "Create a UTF-8 file. To replace the whole file supply its exact expectedRevision from read_file.",
    input: z.strictObject({ path, content: payload, expectedRevision: revision.optional() }),
  },
  {
    name: "edit_file", description: "Replace exactly one literal occurrence at the revision from read_file. Prefer small edits to rewriting large files.",
    input: z.strictObject({ path, expectedRevision: revision, oldText: payload.min(1), newText: payload }),
  },
];
const refusal = {
  text: JSON.stringify({ error: "denied", existence: "unknown", reason: "undisclosed" }),
  evidenceRefs: [],
};
const target = z.object({ path: relative.optional(), expectedRevision: revision.optional() });

export async function recordIntent({ db, lease, operation }: ToolContext, policy: Workspace, grant: Scope) {
  const { call, operationId } = operation;
  const args: unknown = JSON.parse(call.arguments);
  const contract = catalog.find((entry) => entry.name === call.name);
  if (!contract?.input.safeParse(args).success)
    return { text: "invalid tool arguments", evidenceRefs: [] };
  const parsed = target.safeParse(args);
  if (!parsed.success) return refusal;
  const { path, expectedRevision } = parsed.data;
  if (grant.path && path !== undefined && path !== grant.path && !path.startsWith(grant.path + "/")) return refusal;
  if (call.name === "write_file" && !policy.operations.includes(expectedRevision ? "update" : "create")) return refusal;
  if (call.name === "write_file" || call.name === "edit_file") {
    const unresolved = await db.query(
      `select from agent_workspace_intents where root_id=$1 and operation_id<>$2
       and tool in ('write_file','edit_file') and (outcome is null or outcome='outcome_unknown') limit 1`,
      [lease.root_id, operationId],
    );
    if (unresolved.rowCount) return { text: '{"error":"outcome_unknown"}', evidenceRefs: [] };
  }
  const result = await db.query(
    `insert into agent_workspace_intents(operation_id,turn_id,root_id,binding,tool,target,expected_revision,argument_digest,epoch)
     values($1,$2,$3,$4,$5,$6,$7,$8,$9)
     on conflict(operation_id) do update set epoch=excluded.epoch
     where agent_workspace_intents.binding=excluded.binding and agent_workspace_intents.turn_id=excluded.turn_id
       and agent_workspace_intents.tool=excluded.tool and agent_workspace_intents.argument_digest=excluded.argument_digest`,
    [operationId, lease.id, lease.root_id, actorBinding(grant, lease.id, lease.goal_version),
      call.name, path, expectedRevision, digest(args), lease.epoch],
  );
  return result.rowCount ? undefined : refusal;
}

async function active(db: Pool | PoolClient, lease: Lease, operation: Operation, policy: Workspace) {
  const grant = await authorize(db, lease, policy);
  const tool = names.safeParse(operation.call.name);
  if (!grant || !tool.success || !grant.tools.includes(tool.data)) return;
  const binding = actorBinding(grant, lease.id, lease.goal_version);
  const result = await db.query(
    `select least(t.lease_until, clock_timestamp()+interval '20 seconds') as expiry
     from agent_turns t join agent_sessions s on s.id=t.session_id
     join agent_workspace_intents i on i.turn_id=t.id and i.root_id=s.root_id
     join agent_workspace_bindings b on b.root_id=i.root_id and b.revoked_at is null
     where t.id=$1 and t.session_id=$2 and t.epoch=$3 and t.version=$4 and t.input_seq=$5
       and t.goal_version=$6 and t.status='running' and not s.closed and t.lease_until>clock_timestamp()
       and i.operation_id=$7 and i.epoch=t.epoch and i.binding=$8 and i.tool=$9 and i.argument_digest=$10`,
    [lease.id, lease.session_id, lease.epoch, lease.version, lease.input_seq, lease.goal_version,
      operation.operationId, binding, operation.call.name, digest(JSON.parse(operation.call.arguments))],
  );
  if (result.rowCount) return { grant: { ...grant, binding }, expiresAt: z.date().parse(result.rows[0].expiry).getTime() };
}

export function workspaceTools(policy: Workspace): RegisteredTool[] {
  const tools: RegisteredTool[] = catalog.map(({ name, description, input }) => defineReadTool<z.ZodRawShape>({
    name, description, input, roles: ["root", "child"],
    async handler(_, { pool, lease, signal, operation }) {
      const check = () => active(pool, lease, operation, policy);
      const actor = await check();
      if (!actor) {
        await pool.query(
          "update agent_workspace_intents set outcome='denied' where operation_id=$1 and epoch=$2 and outcome is null",
          [operation.operationId, lease.epoch],
        );
        return refusal;
      }
      const result = await execute(policy, actor.grant, operation, tools.map((tool) => tool.model),
        signal, actor.expiresAt, async () => Boolean(await check()));
      const receipt = z.object({ error: z.string().optional(), revision: revision.optional() }).parse(result);
      await pool.query(
        `update agent_workspace_intents set outcome=$2,revision=$3
         where operation_id=$1 and epoch=$4 and (outcome is null or outcome='outcome_unknown')`,
        [operation.operationId, receipt.error ?? "success", receipt.revision, lease.epoch],
      );
      if (!await check() || receipt.error === "denied") return refusal;
      const { image, ...metadata } = result;
      const preview = image ? z.object({ data: z.base64() }).parse(image).data : undefined;
      return { text: JSON.stringify(metadata), ...(preview ? { preview } : {}), evidenceRefs: receipt.error ? [] : [operation.operationId] };
    },
  }));
  return tools.map((tool) => {
    const parameters = { ...tool.model.parameters };
    delete parameters.$schema;
    return { ...tool, model: { ...tool.model, parameters } };
  });
}
