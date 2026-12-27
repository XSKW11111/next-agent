import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { z } from "zod";
import { openRouterDecision } from "../src/infra/open-router-decision";
import { compareTrials, summarize, trialSchema } from "../src/service/eval/inspect-turn";
import { recordedSupport } from "../src/service/eval/support-fixture";
import { runSuite } from "../src/service/eval/support-suite";

let stage = "configuration";
try {
  const profile = z.enum(["recorded", "openrouter"]).default("recorded").parse(process.env.AGENT_PROFILE);
  const model = profile === "recorded" ? "scripted" : z.string().trim().min(1).parse(process.env.AI_MODEL);
  const decide =
    profile === "recorded"
      ? recordedSupport
      : openRouterDecision(
          { openRouterApiKey: z.string().trim().min(1).parse(process.env.OPENROUTER_API_KEY), model, stream: true },
          fetch,
        );
  const count = z.coerce.number().int().positive().default(1).parse(process.env.EVAL_TRIALS);
  const connectionString = z.string().min(1).parse(process.env.AGENT_TEST_DATABASE_URL);
  stage = "baseline input";
  const baseline = process.argv[2];
  const prior = baseline
    ? z.object({ trials: z.array(trialSchema).min(1) }).parse(JSON.parse(await readFile(baseline, "utf8")))
    : undefined;
  stage = "support evaluation";
  const pool = new Pool({ connectionString });
  try {
    const trials = await runSuite(pool, decide, count);
    stage = "matching case and trial keys";
    const comparison = prior ? compareTrials(prior.trials, trials) : undefined;
    console.log(JSON.stringify({ profile, model, trials, summary: summarize(trials), comparison }, null, 2));
  } finally {
    await pool.end();
  }
} catch {
  // JSON parsing and database errors can contain input fragments or credentials.
  console.error("Support evaluation failed during " + stage + ".");
  process.exitCode = 1;
}
