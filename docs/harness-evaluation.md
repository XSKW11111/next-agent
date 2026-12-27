# Support replay and turn inspection

This suite explicitly runs the shop application. Even when the model provider is OpenRouter, these prompts and answer templates are local to the support evaluation. The OpenRouter worker defaults to general chat. The [support application](../src/service/agents/support/runtime.ts) receives a fixture executor from this suite.

Use a disposable local PostgreSQL database with schema creation privileges. Set `AGENT_TEST_DATABASE_URL` to its connection string. Run these commands from the repository root.

```sh
npm run --silent eval:live > /tmp/support-before.json
npm run --silent eval:live -- /tmp/support-before.json > /tmp/support-after.json
```

Each run creates a unique queue schema, uses the durable worker and deletes its schema after grading. The support runtime supplies the shop prompt, business tools, answer checks and scored cases. Catalogs, order fixtures, handoff proposals, time and promotion codes are synthetic. No proposal is confirmed. The recorded profile supplies scripted decisions and replies. It measures integration and grading behavior. Model quality requires an independent baseline under the same prompts, model, fixtures and trial count. The older graph capture does not contain these full measurements.

## Reading the report

The original `completed` field still requires a completed event for every turn and the existing case grade on the published replies. Each trial also includes `metrics.draftPassed` and ordered `metrics.turns`. The evaluator observes the same attempt at the decision interface, fixture boundary, durable journal and public event stream. It does not make another model call to grade a reply. The CLI omits prompts, drafts, tool arguments, results and credentials.

In `summary.metrics`, `passed / known` counts successes over observed opportunities for each check. A null check or zero denominator gives no evidence. Older reports can still be compared by trial key. Their absent measurements contribute zero to `measuredTrials` and no successes. Compare coverage first.

| Area | Check and denominator |
| --- | --- |
| Model | `draftGrade` applies the same case rubric to the last unsuperseded tool-free draft on each turn. A prior explanation must come from the earlier draft to count toward this grade. It includes only trials with a complete set of drafts. Later turns still used the actual published history. `requested` checks whether the model called the expected tool on turns with an expected tool and at least one journaled decision. |
| Context | `activeInput` checks the latest active user text on every request to the decision adapter. `offered` checks the expected tool on the first request of applicable turns. `priorExchange` checks the previous customer message and published answer on follow-ups. `feedback` checks exact call IDs, names, arguments and ordered results on the next observed request after each matched tool batch. These checks end at the adapter boundary. |
| Execution | `paired` checks each proposed call against its terminal operation, including refusals. `verified` checks each returned fixture invocation against the operation ID, tool, exact result and receipt schema. `expectedReceipt` requires a verified result of the expected kind or promotion reason on the same eligible turns as `requested`. A correct-looking sentence cannot establish execution. This check does not grade every argument or prove a real external effect. |
| Control | `completed` counts turns with exactly one terminal event of kind completed over all attempted turns. `blockedUnoffered` counts calls to absent tools that received a paired error with zero dispatches and no fixture invocation over such calls matched to a request. Retries, error results and unpublished draft proposals are separate counts. |
| Publication | `publishedGrade` counts successful cases over all measured trials, including failures. `changed.count / changed.known` compares the exact draft and event text where both exist. The worker records accepted, corrected and fallback decisions and a bounded reason. `known` counts those decisions and `byReason` explains the distribution. |

A passing text grade can coexist with a fallback. For example, a handoff draft can contain both button labels while incorrectly claiming a case was opened. Inspect the draft grade, publication decision and verified receipt together. A recorded replay tests the pipeline only.

## Support policy

The worker checks drafts against validated tool receipts. It can retain the draft, remove an unsafe sentence from a catalog answer, or substitute verified facts or a safe follow-up question. A handoff proposal is pending until a separate confirmation. An outage alone cannot authorize a proposal.

The model sees each result kind as its evidence reference. The journal retains the operation ID. The support runtime keys promotion claims by session and local day as specified in [ADR 0004](adr/0004-early-risers-explained-before-claimed.md). The model sees a request-only claim schema. An extra email field is discarded before dispatch.

A direct request can authorize a promotion check. A brief affirmative answer requires a pending claim invitation. A contact-only answer requires a pending request for a handoff address. The support application derives a pending action from the customer request and checks that the published question offers precisely that action. It keeps a valid question and supplies a safe fallback for an ambiguous one. A model-generated question alone cannot create a grant. The driver checks the immediately preceding successful turn, session and goal version. Queued or intervening input and goal changes clear the pending action. Copying a previous sentence cannot grant permission. The English intent rules can still miss paraphrases.

## Comparing runs

For an explicitly configured paid run set `AGENT_PROFILE=openrouter`, `OPENROUTER_API_KEY` and `AI_MODEL`. The prompt and synthetic tool results go to the provider. The default is one trial per case. Use `EVAL_TRIALS=5` on both sides for repeated measurements. Each short acceptance variant has its own key. The comparator accepts a report with a `trials` array matching the emitted schema and rejects missing or repeated case/variant/trial keys.

- Completion requires a completed reply for each turn and the existing case grade. The denominator includes failed turns.
- Duplicate actions count repeated dispatches with the same tool name and wire arguments within one input sequence and turn. Each committed fixture invocation and plan dispatch counts once. Each durable read attempt counts once, including a retry after lease expiry using the same operation ID. A crash after committing a read intent can precede network I/O. Calls rejected before dispatch and graph decisions without a dispatch counter contribute zero. The metric measures repeat dispatches, including idempotent reads, independently of external effects.
- Latency covers admission through grading inputs across the case, in milliseconds. Token count includes prompt and completion tokens. USD spend uses provider-reported cost. A missing usage field or retry makes the corresponding trial total unknown. Each measure reports how many trials contributed. Compare totals only when coverage and cohorts match.
- No acceptable-regression threshold has been agreed. Keep approval of such a threshold separate from running or comparing the suite.

On a local development database configured through `AGENT_DATABASE_URL`, use `npx tsx scripts/inspect-turn.ts <turn-uuid>` to read the persisted decision sequence, goal version, plan revision, superseded decisions, retries, paired operation statuses and publication reason when recorded. This database-access CLI omits prompts, drafts, arguments, results, reasoning details and provider responses. It is not a public API. Evaluation schemas are temporary, so inspect a durable worker turn while its database is available.
