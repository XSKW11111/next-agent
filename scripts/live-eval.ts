import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { z } from "zod";
import { openRouterDecision } from "../src/infra/open-router-decision";
import { compareTrials, summarize } from "../src/service/eval/inspect-turn";
import { recordedSupport } from "../src/service/eval/support-fixture";
import { runSuite } from "../src/service/eval/support-suite";

const profile = z.enum(["recorded", "openrouter"]).default("recorded").parse(process.env.AGENT_PROFILE);
const decide =
  profile === "recorded"
    ? recordedSupport
    : openRouterDecision(
        {
          openRouterApiKey: z.string().trim().min(1).parse(process.env.OPENROUTER_API_KEY),
          model: z.string().trim().min(1).parse(process.env.AI_MODEL),
          stream: true,
        },
        fetch,
      );
const count = z.coerce.number().int().positive().default(1).parse(process.env.EVAL_TRIALS);
const baseline = process.argv[2];
const prior: unknown = baseline ? JSON.parse(await readFile(baseline, "utf8")) : undefined;
const pool = new Pool({ connectionString: z.string().min(1).parse(process.env.AGENT_TEST_DATABASE_URL) });
try {
  const trials = await runSuite(pool, decide, count);
  const comparison = baseline
    ? compareTrials(z.object({ trials: z.unknown() }).parse(prior).trials, trials)
    : undefined;
  console.log(
    JSON.stringify(
      {
        profile,
        model: profile === "recorded" ? "scripted" : process.env.AI_MODEL,
        trials,
        summary: summarize(trials),
        comparison,
      },
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
