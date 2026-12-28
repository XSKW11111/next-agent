import type { Pool } from "pg";
import { z } from "zod";
import type { Decide } from "../harness/contracts";
import { generalAgent } from "./general";
import { webSearchTool } from "./web-search";
import { workspaceTools } from "./workspace";

function grants(value: string | undefined) {
  if (!value?.trim()) return new Set<string>();
  const names = new Set(value.split(",").map((entry) => entry.trim()));
  if (names.has("execute_command") && !names.has("read_file"))
    throw Error("execute_command requires read_file for the same role");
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
  const available = [...workspaceTools];
  if (requested.has("web_search")) available.push(searchProvider(env));
  for (const name of requested) {
    if (!available.some((tool) => tool.model.name === name)) throw Error("Unknown general tool grant");
  }
  const granted = available.filter((tool) => requested.has(tool.model.name)).map((tool) => ({
    ...tool,
    roles: tool.roles.filter((role) => (role === "root" ? root : child).has(tool.model.name)),
  }));
  return generalAgent(decide, granted, pool);
}
