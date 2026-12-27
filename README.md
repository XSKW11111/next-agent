# next-agent

This package typechecks TypeScript, runs tests, and builds the Next.js app.

## Run durable chat locally

Use Node 22 and PostgreSQL. Install with `npm ci --legacy-peer-deps`. Export the values from [.env.example](.env.example) into both terminal sessions. The API and worker need the same `AGENT_DATABASE_URL`. Use a dedicated server role that owns the agent tables. The API checks the session cookie on admission and replay. Row security prevents direct access by unprivileged database roles.

Apply each agent migration once in filename order. For manual setup on an empty local database, use a PostgreSQL URL accepted by both the client and psql.

```sh
for migration in supabase/migrations/*_agent*.sql; do
  psql --dbname="$AGENT_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$migration" || break
done
```

Run `npm run dev` and open the local address shown by Next. In the second terminal start the worker with `AGENT_PROFILE=recorded npm run agent:worker`. The deterministic profile supports the comparison walkthrough below. Other prompts make a synthetic read and echo the latest user message. Set `AGENT_RECORDED_DELAY_MS=1500` to test steering during generation. Reload the chat to replay the persisted conversation. Disconnecting a browser leaves admitted work in PostgreSQL.

To use the live OpenRouter adapter, supply `OPENROUTER_API_KEY` and `AI_MODEL` in the worker environment, then run `AGENT_PROFILE=openrouter npm run agent:worker`. This profile sends the selected context to OpenRouter and incurs provider charges. The worker reserves a spend estimate before generation. Reported cost reconciles the reservation. Missing cost or an interrupted response consumes the estimate.

### Delegate a comparison and recover it

Start a fresh session with `AGENT_RECORDED_DELAY_MS=1500 AGENT_CHILD_IDLE_MS=2000 AGENT_PROFILE=recorded npm run agent:worker`. The recorded profile follows four exact messages. The live profile makes its own decisions.

1. Send “Compare A and B on delivery time, cost and reviewers. Delegate the second review.” as a new turn. The main agent records criteria and reads A.
2. While B is running, apply “Use C instead of B.” to the current turn with goal replacement checked. The database fences the outstanding B request when it admits the correction.
3. Queue “Summarize in one paragraph.” as a new turn. Reload to replay progress. To exercise crash recovery, stop the worker after C returns and restart it. A running lease becomes reclaimable after 60 seconds. Check for one comparison and one summary citing A §1 and C §1.
4. After idle expiry send “Ask the same C reviewer to verify its citation.” in a new turn. Verify that the two completed C rows in `agent_requests` have the same child ID and distinct parent and child turn IDs. The reviewer restores its prior findings and can read only C.

`AGENT_CHILD_IDLE_MS` defaults to 900000. The worker checkpoints each transition and releases runtime resources between steps. Expiry keeps the checkpoint. `close_agent` permanently retires a reviewer. A session-authenticated `DELETE /api/chat/sessions/{id}/messages` closes the entire family in one transaction. Both retain audit history.

The browser receives server-sent events using `?after=<sequence>`. It resumes from the last contiguous event and discards repeats. The same endpoint returns JSON for replay. Tool acknowledgments and private child history stay out of the public progress stream. A later `child.result` has an immutable parent turn and goal version.

For the deterministic PostgreSQL walkthrough and races, set `AGENT_TEST_DATABASE_URL` to a disposable database and run `npm test -- src/service/harness/children.test.ts`.

## Check the package

Run `npm run typecheck`, `npm run lint`, `npm test` and `npm run build`. To include the PostgreSQL integration suites, export `AGENT_TEST_DATABASE_URL` for a disposable local database with schema creation privileges before running `npm test`. Each suite creates a randomly named schema, applies its migrations there and drops that schema on teardown. Suites requiring PostgreSQL skip when the variable is absent.

## Start a production build locally

Run `npm start` after building. Keep the worker running in its own terminal.
