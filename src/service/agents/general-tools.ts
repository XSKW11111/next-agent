import type { Pool } from "pg";
import { z } from "zod";
import type { Decide } from "../harness/contracts";
import { generalAgent } from "./general";
import { webSearchTool } from "./web-search";
import { workspaceTools } from "./workspace";
import { defineReadTool } from "../harness/tool-registry";
import { executeCommand } from "./workspace-shell";
import { names, provision } from "./workspace-grants";

function grants(value: string | undefined) {
  if (!value?.trim()) return new Set<string>();
  const names = new Set(value.split(",").map((entry) => entry.trim()));
  return names;
}

function searchProvider(env: Readonly<Record<string, string | undefined>>) {
  const provider = z.enum(["wiby", "marginalia"]).parse(env.GENERAL_WEB_SEARCH_PROVIDER);
  if (provider === "wiby") return webSearchTool({ provider });
  const apiKey = env.MARGINALIA_API_KEY?.trim();
  if (!apiKey) throw Error("Marginalia search requires MARGINALIA_API_KEY");
  return webSearchTool({ provider, apiKey });
}

export function configuredGeneralAgent(decide: Decide, pool: Pool, env: Readonly<Record<string, string | undefined>>) {
  const root = grants(env.GENERAL_ROOT_TOOLS);
  const child = grants(env.GENERAL_CHILD_TOOLS);
  const requested = new Set([...root, ...child]);
  const local = [...requested].some((name) => names.safeParse(name).success);
  if (local && requested.has("web_search")) throw Error("Private workspaces require offline tools");
  const workspace = local ? provision(env, root, child) : undefined;
  const available = workspace ? workspaceTools(workspace) : [];
  if (requested.has("execute_command")) available.push(defineReadTool({
    name: "execute_command",
    description: "Run a virtual Bash pipeline in an empty disposable sandbox. No access to workspace files or network.",
    input: z.strictObject({ command: z.string().min(1).max(4096) }),
    roles: ["root", "child"],
    async handler({ command }, { signal }) {
      const result = await executeCommand(command, {}, signal);
      return { text: JSON.stringify(result), evidenceRefs: [] };
    },
  }));
  if (requested.has("web_search")) available.push(searchProvider(env));
  for (const name of requested) {
    if (!available.some((tool) => tool.model.name === name)) throw Error("Unknown general tool grant");
  }
  const granted = available.filter((tool) => requested.has(tool.model.name)).map((tool) => ({
    ...tool,
    roles: tool.roles.filter((role) => (role === "root" ? root : child).has(tool.model.name)),
  }));
  return generalAgent(decide, granted, pool, workspace);
}
