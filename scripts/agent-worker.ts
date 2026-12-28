import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { agentPool, stopAgentPool } from "../src/infra/agent-pool";
import { openRouterDecision } from "../src/infra/open-router-decision";
import { runStep, type Runtime } from "../src/service/harness/driver";
import { configuredGeneralAgent } from "../src/service/agents/general-tools";
import type { Decide } from "../src/service/harness/contracts";
import { pilotAgent } from "../src/service/agents/pilot/agent";
import { recordedAgent } from "../src/service/agents/pilot/recorded-review";

const profile = z.enum(["recorded", "openrouter"]).parse(process.env.AGENT_PROFILE);

const liveAgent = z.enum(["none", "pilot"]).default("none").parse(process.env.AGENT_TOOLS) === "pilot"
  ? pilotAgent
  : (decide: Decide) => configuredGeneralAgent(decide, agentPool(), process.env);
const runtime: Runtime = profile === "recorded"
  ? recordedAgent(z.coerce.number().int().min(0).max(40000).default(0).parse(process.env.AGENT_RECORDED_DELAY_MS))
  : liveAgent(openRouterDecision(
      {
        openRouterApiKey: z.string().trim().min(1).parse(process.env.OPENROUTER_API_KEY),
        model: z.string().trim().min(1).parse(process.env.AI_MODEL),
        stream: true,
      },
      fetch,
    ));

const controller = new AbortController();
process.once("SIGTERM", () => controller.abort());
process.once("SIGINT", () => controller.abort());

async function work() {
  const pool = agentPool();
  while (!controller.signal.aborted) {
    try {
      if (await runStep(pool, runtime)) continue;
    } catch (error) {
      console.error({ event: "agent.step.failed", error: error instanceof Error ? error.name : "unknown" });
    }
    await delay(200, undefined, { signal: controller.signal }).catch((error) => {
      if (!controller.signal.aborted) throw error;
    });
  }
}

// Each loop claims a different ready turn. The family transaction still
// serializes state changes, while two provider requests can overlap. Additional
// ready assignments stay durable and are eligible for the next free worker.
try {
  await Promise.all([work(), work()]);
} finally {
  controller.abort();
  await stopAgentPool();
}
