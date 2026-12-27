import { Pool } from "pg";
import { z } from "zod";

let pool: Pool | undefined;

export function agentPool(): Pool {
  if (!pool) {
    const connectionString = z.url({ protocol: /^postgres(ql)?$/ }).parse(process.env.AGENT_DATABASE_URL);
    pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
    pool.on("error", () => console.error({ event: "agent.pool.disconnected" }));
  }
  return pool;
}

export async function stopAgentPool() {
  const active = pool;
  pool = undefined;
  await active?.end();
}
