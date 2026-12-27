import { z } from "zod";
import { agentPool, stopAgentPool } from "../src/infra/agent-pool";
import { inspectTurn } from "../src/service/eval/inspect-turn";
import { runSchema as pilotRunSchema } from "../src/service/agents/pilot/state";
import { runSchema } from "../src/service/harness/state";

const id = z.uuid().parse(process.argv[2]);
try {
  const result = await agentPool().query("select id,status,state from agent_turns where id=$1", [id]);
  const row = z.object({ id: z.uuid(), status: z.string(), state: z.union([runSchema, pilotRunSchema]) }).parse(result.rows[0]);
  console.log(JSON.stringify({ id: row.id, status: row.status, ...inspectTurn(row.state) }, null, 2));
} finally {
  await stopAgentPool();
}
