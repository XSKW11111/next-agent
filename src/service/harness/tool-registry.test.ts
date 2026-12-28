import { Client, Pool } from "pg";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { runSchema } from "./state";
import { buildRegistry, defineReadTool, defineTool, type ToolContext } from "./tool-registry";

const db = new (class extends Client {
  release = vi.fn();
})();
const root = crypto.randomUUID();
function context(args: string, session = root): ToolContext {
  return {
    db,
    state: runSchema.parse({}),
    lease: {
      id: crypto.randomUUID(),
      root_id: root,
      session_id: session,
      epoch: 1,
      version: 1,
      input_seq: 1,
      cursor_seq: 0,
      goal_version: 1,
      state: {},
    },
    operation: {
      operationId: crypto.randomUUID(),
      status: "pending",
      call: { id: "call", name: "find", arguments: args },
    },
  };
}

const input = z.strictObject({ query: z.string().trim().min(1) });
const definition = {
  name: "find",
  description: "Find evidence",
  input,
  roles: ["root"] as const,
  effect: "read" as const,
  approval: "none" as const,
  async handler({ query }: z.output<typeof input>, { operation }: ToolContext) {
    return { text: query, evidenceRefs: [operation.call.id] };
  },
};
const tool = defineTool(definition);
const registry = buildRegistry([tool]);

it("rejects duplicate names even for disjoint roles", () => {
  expect(() => buildRegistry([tool, defineTool({ ...definition, roles: ["child"] })])).toThrow(/find/);
});

it("reserves the driver plan tool name", () => {
  expect(() => buildRegistry([defineTool({ ...definition, name: "update_plan" })])).toThrow(/update_plan/);
});

it("publishes the input contract and executes the parsed input in context", async () => {
  expect(registry.tools("root", ["find"])).toMatchObject([
    {
      name: "find",
      description: "Find evidence",
      parameters: { type: "object", required: ["query"], additionalProperties: false },
    },
  ]);
  expect(await registry.execute(context('{"query":"  evidence "}'), ["find"], 2)).toEqual({
    text: "evidence",
    evidenceRefs: ["call"],
  });
});

it("checks current permissions and the session role again after discovery", async () => {
  expect(registry.tools("child", ["find"])).toEqual([]);
  expect(registry.tools("root", [])).toEqual([]);
  const args = '{"query":"secret"}';
  const denied = { text: "tool not allowed", evidenceRefs: [] };
  expect(await registry.execute(context(args, crypto.randomUUID()), ["find"], 1)).toEqual(denied);
  expect(await registry.execute(context(args), [], 1)).toEqual(denied);
  expect(await buildRegistry([]).execute(context(args), ["find"], 1)).toEqual(denied);
});

it("lets a permitted child run a child tool and propagates service failures", async () => {
  const child = buildRegistry([
    defineTool({
      ...definition,
      roles: ["child"],
      async handler({ query }) {
        if (query === "fail") throw new Error("database offline");
        return { text: query, evidenceRefs: [] };
      },
    }),
  ]);
  const session = crypto.randomUUID();
  expect(await child.execute(context('{"query":"ok"}', session), ["find"], 1)).toEqual({
    text: "ok",
    evidenceRefs: [],
  });
  await expect(child.execute(context('{"query":"fail"}', session), ["find"], 1)).rejects.toThrow(
    "database offline",
  );
});

it.each(["not JSON", "null", '{"query":" "}', '{"query":"ok","role":"root"}'])(
  "rejects malformed arguments %s",
  async (args) => {
    expect(await registry.execute(context(args), ["find"], 1)).toEqual({
      text: "invalid tool arguments",
      evidenceRefs: [],
    });
  },
);

it("rejects mixed decisions for isolated tools", async () => {
  const isolated = buildRegistry([defineTool({ ...definition, effect: "session", concurrency: "isolated" })]);
  const call = context('{"query":"ok"}');
  expect(await isolated.execute(call, ["find"], 2)).toEqual({
    text: "find must be an isolated decision",
    evidenceRefs: [],
  });
  expect(await isolated.execute(call, ["find"], 1)).toEqual({ text: "ok", evidenceRefs: ["call"] });
});

it("blocks direct dispatch of approval tools and external writes", async () => {
  const handler = vi.fn(definition.handler);
  for (const restricted of [
    defineTool({ ...definition, handler, approval: "required" }),
    defineTool({ ...definition, handler, effect: "external", approval: "required" }),
  ]) {
    const guarded = buildRegistry([restricted]);
    expect(guarded.tools("root", ["find"])).toEqual([]);
    expect(await guarded.execute(context('{"query":"ok"}'), ["find"], 1)).toEqual({
      text: "tool not allowed",
      evidenceRefs: [],
    });
  }
  expect(handler).toHaveBeenCalledTimes(0);
});

it("defers authorized reads and checks the grant, role and arguments again outside the lock", async () => {
  const signal = new AbortController().signal;
  const pool = new Pool();
  const handler = vi.fn(async ({ query }: z.output<typeof input>) => ({ text: query, evidenceRefs: [] }));
  const reads = buildRegistry([defineReadTool({ name: "find", description: "Find", input, roles: ["root"], handler })]);
  const call = context('{"query":"  evidence "}');
  expect(await reads.execute(call, ["find"], 1)).toBeUndefined();
  expect(handler).toHaveBeenCalledTimes(0);
  const invoke = ({ lease, operation }: ToolContext, grants: string[]) =>
    reads.read({ pool, signal, lease, operation }, grants);
  expect(await invoke(call, [])).toEqual({ text: "tool not allowed", evidenceRefs: [] });
  expect(await invoke(context('{"query":"ok"}', crypto.randomUUID()), ["find"])).toEqual({
    text: "tool not allowed", evidenceRefs: [],
  });
  expect(await invoke(context("{}"), ["find"])).toEqual({ text: "invalid tool arguments", evidenceRefs: [] });
  expect(await invoke(call, ["find"])).toEqual({ text: "evidence", evidenceRefs: [] });
  expect(handler).toHaveBeenCalledExactlyOnceWith({ query: "evidence" }, {
    pool, signal, operation: call.operation, lease: call.lease,
  });
  await pool.end();
});
