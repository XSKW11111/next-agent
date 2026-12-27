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

Run `npm run dev` and open the local address shown by Next. In the second terminal start the worker with `AGENT_PROFILE=recorded npm run agent:worker`. This deterministic profile makes a synthetic read and replies with the latest user message. Set `AGENT_RECORDED_DELAY_MS=1500` to test steering during generation. Reload the chat to replay the persisted conversation. Disconnecting a browser leaves admitted work in PostgreSQL.

To use the live OpenRouter adapter, supply `OPENROUTER_API_KEY` and `AI_MODEL` in the worker environment, then run `AGENT_PROFILE=openrouter npm run agent:worker`. This profile sends the selected context to OpenRouter and incurs provider charges. The worker reserves a spend estimate before generation. Reported cost reconciles the reservation. Missing cost or an interrupted response consumes the estimate.

## Check the package

Run `npm run typecheck`, `npm run lint`, `npm test` and `npm run build`. To include the PostgreSQL integration suites, export `AGENT_TEST_DATABASE_URL` for a disposable local database with schema creation privileges before running `npm test`. Each suite creates a randomly named schema, applies its migrations there and drops that schema on teardown. Suites requiring PostgreSQL skip when the variable is absent.

## Start a production build locally

Run `npm start` after building. Keep the worker running in its own terminal.
