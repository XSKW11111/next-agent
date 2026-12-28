import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runSchema } from "../harness/state";
import { createSession, transaction } from "../harness/store";
import { buildRegistry } from "../harness/tool-registry";
import { workspaceTools } from "./workspace";
import { executeCommand } from "./workspace-shell";

const registry = buildRegistry(workspaceTools);
const connectionString = process.env.AGENT_TEST_DATABASE_URL;
const schema = "files_" + crypto.randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
const root = crypto.randomUUID();
const other = crypto.randomUUID();

async function call(name: string, input: unknown, rootId = root, sessionId = rootId) {
  const context = {
    lease: {
      id: crypto.randomUUID(),
      root_id: rootId,
      session_id: sessionId,
      epoch: 1,
      version: 1,
      input_seq: 1,
      cursor_seq: 0,
      goal_version: 1,
      state: {},
    },
    operation: {
      operationId: crypto.randomUUID(),
      status: "pending" as const,
      call: { id: "test", name, arguments: JSON.stringify(input) },
    },
  };
  const result = await transaction(pool, (db) =>
    registry.execute({ ...context, db, state: runSchema.parse({}) }, [name], 1),
  );
  const observation =
    result ?? (await registry.read({ ...context, pool, signal: new AbortController().signal }, [name]));
  if (name === "execute_command" || name === "read_file") {
    const success = observation.text.includes('"exitCode":0') || observation.text.includes('"content":');
    expect(observation.evidenceRefs).toEqual(success ? [context.operation.operationId] : []);
  }
  if (name === "write_file" || name === "edit_file") {
    const saved = observation.text.includes('"version":');
    expect(observation.evidenceRefs).toEqual(saved ? [context.operation.operationId] : []);
  }
  return observation.text;
}

describe.skipIf(!connectionString)("root workspace", () => {
  beforeAll(async () => {
    await pool.query("create schema " + schema);
    for (const migration of ["20261227000000_agent", "20261227000400_agent_workspace"]) {
      await pool.query(await readFile("supabase/migrations/" + migration + ".sql", "utf8"));
    }
    await createSession(pool, root, "a".repeat(64));
    await createSession(pool, other, "b".repeat(64));
  });
  afterAll(async () => {
    await pool.query("drop schema " + schema + " cascade");
    await pool.end();
  });

  it("shares only family files, rejects ambiguous edits and fences competing revisions", async () => {
    const path = "docs/report.txt";
    const input = { path, content: "first first" };
    expect(await call("write_file", input)).toContain('"version":1');
    expect(await call("write_file", input)).toContain("conflict");
    expect(await call("read_file", { path }, other)).toContain("not found");
    expect(await call("search_files", { query: "first" }, other)).toBe("[]");
    expect(await call("list_directory", {}, root, crypto.randomUUID())).toContain("docs/");
    expect(await call("list_directory", { path: "docs" })).toContain("report.txt");
    expect(await call("search_files", { query: "first" })).toContain(path);
    const edit = { path, oldText: "first", newText: "$&", expectedVersion: 1 };
    expect(await call("edit_file", edit)).toContain("unique");
    const update = { ...edit, oldText: input.content };
    const edits = await Promise.all([call("edit_file", update), call("edit_file", update)]);
    expect(edits.filter((text) => text.includes("conflict"))).toHaveLength(1);
    expect(await call("read_file", { path })).toContain('"content":"$&"');
    expect(await call("write_file", { path: "docs", content: "" })).toContain("conflict");
    expect(await call("write_file", { path: path + "/x", content: "" })).toContain("conflict");
    expect(await call("execute_command", { command: "cat docs/report.txt" })).toContain("$&");
    expect(await call("execute_command", { command: "cat docs/report.txt" }, other)).toContain(
      '"exitCode":1',
    );
  });

  it("denies unsafe paths and oversized content", async () => {
    for (const path of ["../x", "x/../y", "/etc/passwd", "a//b", ".", "x\\y", "x\0"]) {
      expect(await call("write_file", { path, content: "" })).toBe("invalid tool arguments");
    }
    expect(await call("write_file", { path: "x", content: "界".repeat(6000) })).toBe(
      "invalid tool arguments",
    );
  });
});

it("runs pipelines with temporary writes and blocks host access and bridges", async () => {
  const signal = new AbortController().signal;
  const command = 'grep a notes | sort > result; cat result; echo "\$AGENT_TEST_DATABASE_URL"';
  expect(await executeCommand(command, { notes: "z\nba\naa\n" }, signal)).toEqual({
    exitCode: 0,
    stdout: "aa\nba\n\n",
    stderr: "",
  });
  for (const probe of [
    "cat result",
    "cat /etc/passwd",
    "node -v",
    "python -V",
    "js-exec 1",
    "curl https://example.invalid",
  ]) {
    const blocked = await executeCommand(probe, {}, signal);
    expect(blocked.exitCode).toBeGreaterThan(0);
    expect(blocked.stdout).toBe("");
  }
  expect((await executeCommand("while :; do :; done", {}, signal)).exitCode).toBeGreaterThan(0);
  expect((await executeCommand("yes x | head -c 99999", {}, signal)).stdout.length).toBeLessThanOrEqual(8192);
  const controller = new AbortController();
  const running = executeCommand("while :; do :; done", {}, controller.signal);
  controller.abort();
  await expect(running).rejects.toMatchObject({ name: "AbortError" });
}, 15000);
