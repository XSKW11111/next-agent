# Support replay and turn inspection

Use a disposable local PostgreSQL database with schema creation privileges. Set `AGENT_TEST_DATABASE_URL` to its connection string. From the repository root, run:

```sh
npm run --silent eval:live > /tmp/support-before.json
npm run --silent eval:live -- /tmp/support-before.json > /tmp/support-after.json
```

Each run creates a unique queue schema, uses the durable worker and deletes its schema after grading. The support runtime supplies the existing support prompt, business tools, answer filter and scored cases. Catalogs, order fixtures, handoff proposals, time and promotion codes are synthetic. No proposal is confirmed. The recorded profile supplies scripted decisions and replies. It measures integration and grading behavior. Model quality requires an independent baseline under the same prompts, model, fixtures and trial count. The older graph capture does not contain these full measurements.

The support grade measures the published reply. The worker keeps the raw model decision in its journal. For handoffs and promotion claims, the worker validates each receipt against the tool that ran and renders the outcome from those receipts. A mixed turn includes the read results and any service outage. Read-only turns retain the filtered model draft. When a reply spells out a hyphenated status for an identified order, the worker restores that order’s status label. Compare the draft, tool arguments, model context and published event separately when diagnosing a failure. A passing reply can mask an incorrect draft.

The model sees each result kind as its evidence reference. The journal retains the operation ID. The support runtime keys promotion claims by session and local day as specified in [ADR 0004](adr/0004-early-risers-explained-before-claimed.md). The model sees a request-only claim schema. An extra email field is discarded before dispatch.

A standalone general discount inquiry receives a single invitation naming the terms. For a brief affirmative reply, authorization requires that exact invitation in the immediately preceding published answer and no intervening customer input. Direct requests to claim Early Risers also authorize a check. The English wording rules are conservative, so paraphrases can require clarification. The worker withholds the claim tool without authorization and after the first validated result. A draft asking for more information cannot finish a pending claim. Check the operation journal for an actual eligibility result even when the text grade passes.

Handoff proposals require a request for a person and a matching customer-supplied contact address. If the address is missing, the worker asks for it and accepts an address in the next reply. An order lookup outage alone cannot authorize a proposal. The worker hides action tools after the first valid receipt and rejects unsolicited operations before calling the fixture. Only the server may publish either exact follow-up question. A copied question in a model draft cannot establish consent, even after unsafe sentences are removed. Without an action receipt, common English assertions of completed actions fall back to verified read results or a no-action message. This wording filter cannot detect every paraphrase.

For an explicitly configured paid run set `AGENT_PROFILE=openrouter`, `OPENROUTER_API_KEY` and `AI_MODEL`. The prompt and synthetic tool results go to the provider. The default is one trial per case. Use `EVAL_TRIALS=5` on both sides for repeated measurements. Each short acceptance variant has its own key. The comparator accepts a report with a `trials` array matching the emitted schema and rejects missing or repeated case/variant/trial keys.

- Completion requires a completed reply for each turn and the existing case grade. The denominator includes failed turns.
- Duplicate actions count repeated dispatches with the same tool name and wire arguments within one input sequence and turn. Each committed fixture invocation and plan dispatch counts once. Each durable read attempt counts once, including a retry after lease expiry using the same operation ID. A crash after committing a read intent can precede network I/O. Calls rejected before dispatch and graph decisions without a dispatch counter contribute zero. The metric measures repeat dispatches, including idempotent reads, independently of external effects.
- Latency covers admission through grading inputs across the case, in milliseconds. Token count includes prompt and completion tokens. USD spend uses provider-reported cost. A missing usage field or retry makes the corresponding trial total unknown. Each measure reports how many trials contributed. Compare totals only when coverage and cohorts match.
- No acceptable-regression threshold has been agreed. Keep approval of such a threshold separate from running or comparing the suite.

On a local development database configured through `AGENT_DATABASE_URL`, use `npx tsx scripts/inspect-turn.ts <turn-uuid>` to read the persisted decision sequence, goal version, plan revision, superseded decisions, retries and paired operation statuses. This database-access CLI omits prompts, drafts, arguments, results, reasoning details and provider responses. It is not a public API. Evaluation schemas are temporary, so inspect a durable worker turn while its database is available.
