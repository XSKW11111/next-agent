import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Lease } from "../harness/store";

export const names = z.enum(["glob", "grep", "read_file", "read_image", "write_file", "edit_file"]);
export const relative = z.string().max(1024).refine((path) =>
  !path || path.split("/").every((part) => part && part !== "." && part !== ".." && part !== "~" && !part.includes(":") && !/[\\\x00-\x1f]/.test(part)),
);
export const delegation = z.strictObject({
  path: relative,
  tools: z.array(names).min(1).max(6),
});
const scope = delegation.extend({ binding: z.string() });
export type Scope = z.infer<typeof scope>;

const absolute = z.string().refine(isAbsolute);
const operations = z.array(z.enum(["create", "update"])).min(1);
export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function provision(env: Readonly<Record<string, string | undefined>>, root: Set<string>, child: Set<string>) {
  if (process.platform !== "darwin") throw Error("Local filesystem MCP requires macOS");
  const directory = realpathSync(absolute.parse(env.GENERAL_WORKSPACE_ROOT));
  const state = realpathSync(absolute.parse(env.GENERAL_WORKSPACE_STATE));
  const python = absolute.parse(env.GENERAL_WORKSPACE_PYTHON ?? resolve(".venv/bin/python"));
  if ([realpathSync(process.cwd()), python, realpathSync(python)].some((file) => file === directory || file.startsWith(directory + "/")))
    throw Error("Workspace must exclude harness and interpreter");
  const privateState = statSync(state);
  if (!privateState.isDirectory() || (privateState.mode & 0o777) !== 0o700 || privateState.uid !== process.getuid?.())
    throw Error("MCP state must be a private operator-owned directory");
  const stateIdentity = statSync(state, { bigint: true });
  const identity = statSync(directory, { bigint: true });
  if (!identity.isDirectory() || directory === "/" || state === directory || state.startsWith(directory + "/"))
    throw Error("Use a project directory and a separate private MCP state directory");
  const policy = {
    executorPlatform: process.platform,
    owner: z.string().regex(/^[0-9a-f]{64}$/).parse(env.GENERAL_WORKSPACE_OWNER),
    session: z.uuid().parse(env.GENERAL_WORKSPACE_SESSION),
    stateDev: String(stateIdentity.dev), stateIno: String(stateIdentity.ino),
    root: directory, state, dev: String(identity.dev), ino: String(identity.ino),
    path: relative.parse(env.GENERAL_WORKSPACE_SCOPE ?? ""),
    tools: names.options.filter((name) => root.has(name) && (name !== "read_image" || env.GENERAL_WORKSPACE_VISION === "1")),
    delegable: names.options.filter((name) => child.has(name) && (name !== "read_image" || env.GENERAL_WORKSPACE_VISION === "1")),
    operations: operations.parse((env.GENERAL_WORKSPACE_OPERATIONS ?? "create").split(",")),
    cooperativeWrites: env.GENERAL_WORKSPACE_COOPERATIVE === "1",
    vision: env.GENERAL_WORKSPACE_VISION === "1",
    python,
  };
  if (policy.delegable.some((name) => !root.has(name))) throw Error("Child grants must be a subset of root grants");
  if (policy.operations.includes("update") && !policy.cooperativeWrites)
    throw Error("Updating existing files requires a cooperative workspace");
  if (root.has("edit_file") && (!root.has("read_file") || !policy.operations.includes("update")))
    throw Error("Editing requires read and update grants");
  return { ...policy, binding: digest(policy) };
}
export type Workspace = ReturnType<typeof provision>;

// Provision lazily under the family lock. Revocation is terminal for a session.
export async function authorize(db: PoolClient | Pool, lease: Lease, policy: Workspace): Promise<Scope | undefined> {
  if (lease.root_id !== policy.session) return;
  const result = await db.query(
    `select b.binding,a.scope as path,a.tools from agent_workspace_bindings b
      join agent_sessions s on s.id=b.root_id and not s.closed and s.owner_hash=$2
      left join agent_requests r on r.child_turn=$3 and r.child_id=$4 and r.root_id=b.root_id and r.outcome is null
      left join agent_turns p on p.id=r.parent_turn and p.goal_version=r.goal_version
        and p.status in ('ready','running','waiting')
      left join agent_workspace_assignments a on a.request_id=r.request_id and a.root_id=b.root_id and p.id is not null
      where b.root_id=$1 and b.binding=$5 and b.revoked_at is null`,
    [lease.root_id, policy.owner, lease.id, lease.session_id, policy.binding],
  );
  if (!result.rowCount) return;
  if (lease.session_id === lease.root_id) return { path: policy.path, tools: policy.tools, binding: policy.binding };
  const parsed = scope.safeParse(result.rows[0]);
  if (!parsed.success || !permits(policy, parsed.data)) return;
  return parsed.data;
}

export async function bind(db: PoolClient, lease: Lease, policy: Workspace) {
  if (lease.session_id !== policy.session || lease.root_id !== policy.session) return;
  await db.query(
    `insert into agent_workspace_bindings(root_id,binding,tools,delegable)
     select id,$3,$4,$5 from agent_sessions where id=$1 and root_id=id and owner_hash=$2 and not closed
     on conflict do nothing`,
    [policy.session, policy.owner, policy.binding, policy.tools, policy.delegable],
  );
}

export function permits(policy: Workspace, request: z.infer<typeof delegation>) {
  if (policy.path && request.path !== policy.path && !request.path.startsWith(policy.path + "/")) return false;
  return request.tools.every((name) => policy.delegable.includes(name)) &&
    (!request.tools.includes("edit_file") || request.tools.includes("read_file")) &&
    (!request.tools.includes("read_image") || policy.vision);
}
