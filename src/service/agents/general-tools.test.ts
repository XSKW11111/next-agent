import { Pool } from "pg";
import { expect, it } from "vitest";
import { configuredGeneralAgent } from "./general-tools";

const pool = new Pool();
const decide = async () => { throw Error("unused"); };

it.each([
  { GENERAL_ROOT_TOOLS: "missing" },
  { GENERAL_ROOT_TOOLS: "read_file", GENERAL_CHILD_TOOLS: "execute_command" },
  { GENERAL_CHILD_TOOLS: "read_file", GENERAL_ROOT_TOOLS: "execute_command" },
  { GENERAL_ROOT_TOOLS: "web_search" },
  { GENERAL_ROOT_TOOLS: "web_search", GENERAL_WEB_SEARCH_PROVIDER: "marginalia" },
  { GENERAL_CHILD_TOOLS: "web_search", GENERAL_WEB_SEARCH_PROVIDER: "https://example.org" },
])("fails startup for invalid tool grants %j", (env) => {
  expect(() => configuredGeneralAgent(decide, pool, env)).toThrow();
});

it.each(["glob", "grep", "read_file", "read_image", "write_file", "edit_file"])(
  "requires an operator binding for %s", (name) => {
    expect(() => configuredGeneralAgent(decide, pool, { GENERAL_ROOT_TOOLS: name })).toThrow();
  },
);

it("grants disposable shell access independently of host file access", () => {
  const runtime = configuredGeneralAgent(decide, pool, { GENERAL_ROOT_TOOLS: "execute_command" });
  expect(runtime.decide).toBe(decide);
});
