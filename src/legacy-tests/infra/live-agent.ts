import type { SupabaseClient } from "@supabase/supabase-js";
import type { ScriptedModel } from "@/legacy-tests/service/agent/support-turn";
import type { AgentConfig } from "@/infra/agent-config";
import { openRouterModel } from "./open-router-model";
import { supabaseServerClient } from "@/infra/supabase-server";

export function liveAgentParts(config: AgentConfig): {
  readonly model: ScriptedModel;
  readonly supabase: SupabaseClient;
  readonly config: AgentConfig;
} {
  return {
    model: openRouterModel(config, fetch),
    supabase: supabaseServerClient(config),
    config,
  };
}
