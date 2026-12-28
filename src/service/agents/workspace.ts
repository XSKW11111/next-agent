import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { defineReadTool, defineTool, type RegisteredTool, type ToolContext } from "../harness/tool-registry";
import { executeCommand } from "./workspace-shell";

const path = z
  .string()
  .min(1)
  .max(180)
  .regex(/^[a-zA-Z0-9._ -]+(\/[a-zA-Z0-9._ -]+)*$/)
  .refine((value) => value.split("/").every((part) => part !== "." && part !== ".." && part.trim() === part));
const content = z
  .string()
  .max(16384)
  .refine(
    (value) =>
      !value.includes("\0") && Buffer.byteLength(value) <= 16384 && Buffer.from(value).toString() === value,
  );
const file = z.object({ path, content, version: z.int().positive() });
const version = z.int().nonnegative().max(2147483646);
const roles = ["root", "child"] as const;
const writePolicy = { roles, effect: "session", approval: "none" } as const;

function observe(value: unknown, reference?: string) {
  return { text: JSON.stringify(value), evidenceRefs: reference ? [reference] : [] };
}

// One statement takes a consistent, bounded snapshot. Session writes already
// hold the family lock inside the driver's fenced transition.
async function snapshot(db: Pool | PoolClient, rootId: string) {
  const result = await db.query(
    "select path,content,version from agent_workspace_files where root_id=$1 order by path limit 65",
    [rootId],
  );
  return z.array(file).max(64).parse(result.rows);
}

async function save({ db, lease, operation }: ToolContext, path: string, content: string, expectedVersion: number) {
  const result =
    expectedVersion === 0
      ? await db.query(
          `insert into agent_workspace_files(root_id,path,content,version)
       select $1,$2,$3,1 where (select count(*) from agent_workspace_files where root_id=$1)<64
       and not exists (select from agent_workspace_files where root_id=$1 and
         (starts_with(path,$2 || '/') or starts_with($2,path || '/')))
       on conflict do nothing returning version`,
          [lease.root_id, path, content],
        )
      : await db.query(
          `update agent_workspace_files set content=$3,version=version+1
       where root_id=$1 and path=$2 and version=$4 returning version`,
          [lease.root_id, path, content, expectedVersion],
        );
  if (!result.rowCount) return observe({ error: "version or path conflict, or file count limit reached" });
  return observe({ path, version: file.shape.version.parse(result.rows[0].version) }, operation.operationId);
}

export const workspaceTools: readonly RegisteredTool[] = [
  defineReadTool({
    name: "list_directory",
    roles,
    description: "List immediate entries in a relative workspace directory. Omit path for root.",
    input: z.object({ path: path.optional() }),
    async handler({ path }, { pool, lease, operation }) {
      const prefix = path ? path + "/" : "";
      const entries = new Set<string>();
      for (const file of await snapshot(pool, lease.root_id)) {
        if (!file.path.startsWith(prefix)) continue;
        const relative = file.path.slice(prefix.length);
        const slash = relative.indexOf("/");
        entries.add(slash < 0 ? relative : relative.slice(0, slash + 1));
      }
      return observe([...entries], operation.operationId);
    },
  }),
  defineReadTool({
    name: "read_file",
    roles,
    description: "Read relative workspace text and version. Continue with nextOffset when present.",
    input: z.object({ path, offset: z.int().min(0).max(16384).optional() }),
    async handler({ path, offset = 0 }, { pool, lease, operation }) {
      const found = (await snapshot(pool, lease.root_id)).find((entry) => entry.path === path);
      if (!found) return observe({ error: "file not found" });
      const characters = Array.from(found.content);
      const end = offset + 4096;
      return observe(
        {
          path,
          version: found.version,
          content: characters.slice(offset, end).join(""),
          nextOffset: end < characters.length ? end : null,
        },
        operation.operationId,
      );
    },
  }),
  defineReadTool({
    name: "search_files",
    roles,
    description: "Find workspace paths containing a case-sensitive literal string.",
    input: z.object({ query: content.min(1).max(256) }),
    async handler({ query }, { pool, lease, operation }) {
      const files = await snapshot(pool, lease.root_id);
      return observe(
        files.filter((file) => file.content.includes(query)).map((file) => file.path),
        operation.operationId,
      );
    },
  }),
  defineTool({
    name: "write_file",
    ...writePolicy,
    description: "Create relative text file (16 KiB max). To replace, supply current expectedVersion.",
    input: z.object({ path, content, expectedVersion: version.optional() }),
    handler: ({ path, content, expectedVersion = 0 }, context) =>
      save(context, path, content, expectedVersion),
  }),
  defineTool({
    name: "edit_file",
    ...writePolicy,
    description: "Replace one unique literal oldText at the version returned by read_file.",
    input: z.object({ path, expectedVersion: version.positive(), oldText: content.min(1), newText: content }),
    async handler({ path, expectedVersion, oldText, newText }, context) {
      const files = await snapshot(context.db, context.lease.root_id);
      const found = files.find((entry) => entry.path === path);
      if (!found || found.version !== expectedVersion)
        return observe({ error: "file not found or version conflict" });
      if (
        !found.content.includes(oldText) ||
        found.content.indexOf(oldText) !== found.content.lastIndexOf(oldText)
      )
        return observe({ error: "oldText must have one unique match" });
      const updated = content.safeParse(found.content.replace(oldText, () => newText));
      if (!updated.success) return observe({ error: "file exceeds 16 KiB" });
      return save(context, path, updated.data, expectedVersion);
    },
  }),
  defineReadTool({
    name: "execute_command",
    roles,
    description:
      "Run a virtual Bash pipeline on a disposable workspace copy. No network or host access. Use write_file or edit_file to persist.",
    input: z.object({ command: content.min(1).max(4096) }),
    async handler({ command }, { pool, lease, signal, operation }) {
      const files = await snapshot(pool, lease.root_id);
      const result = await executeCommand(
        command,
        Object.fromEntries(files.map((file) => [file.path, file.content])),
        signal,
      );
      return observe(result, result.exitCode === 0 ? operation.operationId : undefined);
    },
  }),
];
