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

Live chat accepts open-ended requests in the user's language and format. It publishes the model's answer without the shop's response templates or the recorded walkthrough's citation and summary formatting. The default worker can plan and delegate general tasks. It gives helpers no tools by default. To enable synthetic document review and simulated handoffs, run `AGENT_TOOLS=pilot AGENT_PROFILE=openrouter npm run agent:worker`. Use a separate database for each application so workers never claim another application’s sessions. The worker checks permissions, waits for pending work and uses verified receipts for approval outcomes. A free-form answer by itself does not prove that an action ran.

The [support evaluation](docs/harness-evaluation.md) loads its own shop instructions, tools and publisher. Its scores describe that application. They do not measure general chat.

### Grant general tools to the worker

Apply the migrations through `20261227000400_agent_workspace.sql`. Use Node 22.22 or later in the Node 22 line. The general worker accepts two independent comma-separated lists. An empty list grants no optional tools. All helpers use the child list, including helpers resumed on a later turn. Configure every worker on the database alike and restart them together when changing grants. A helper can share findings with its parent, so each role can learn information available to the other.

```sh
export GENERAL_ROOT_TOOLS=list_directory,read_file,search_files,write_file,edit_file,execute_command
export GENERAL_CHILD_TOOLS=list_directory,read_file,search_files
AGENT_PROFILE=openrouter AGENT_TOOLS=none npm run agent:worker
```

Try “Create notes/title.txt containing Sunrise. Ask a helper to verify the contents. Then run `wc -c notes/title.txt` and report both results.”

Each root session and its helpers share one PostgreSQL workspace across turns. Use relative paths up to 180 characters with letters, digits, spaces, dots, underscores, slashes and hyphens. A workspace holds up to 64 UTF-8 text files of 16 KiB each. File contents and tool results can enter model context. Even without `read_file`, a role can test for text with `search_files` or infer matches by attempting `edit_file` at a known version.

| Grant | Behavior |
| --- | --- |
| `list_directory` | List immediate entries. Omit `path` for the workspace root. |
| `read_file` | Read up to 4,096 characters at a time. Pass `nextOffset` back as `offset` to continue. |
| `search_files` | Find paths containing a case-sensitive literal `query`. |
| `write_file` | Create with `path` and `content`. Supply the current `expectedVersion` to replace a file. |
| `edit_file` | Replace a unique literal `oldText` with `newText` at `expectedVersion`. |
| `execute_command` | Run a virtual Bash subset on a disposable copy. The same role must have `read_file`. |

The shell uses just-bash in a separate Node process with an in-memory filesystem, a three-second deadline and up to 8,192 characters per output stream. It supports pipelines and redirection within the command. It has no host shell, credentials, network tools or persistent writes. Save lasting changes with the file tools. The process limits reduce risk. Use OS isolation for deployments that require a hardened sandbox for hostile workloads.

To enable `web_search`, select a provider explicitly and grant access to each intended role. This example gives search only to helpers.

```sh
GENERAL_WEB_SEARCH_PROVIDER=wiby GENERAL_CHILD_TOOLS=web_search AGENT_PROFILE=openrouter AGENT_TOOLS=none npm run agent:worker
```

[Wiby](https://wiby.me/) offers keyless search of a smaller index of classic websites. Include a link to Wiby when presenting its results. For [Marginalia Search](https://about.marginalia-search.com/article/api/), set `GENERAL_WEB_SEARCH_PROVIDER=marginalia` and supply `MARGINALIA_API_KEY` in the worker environment. Respect provider terms, licensing and quotas. Search returns up to five untrusted snippets and source URLs. It sends the model's query to the selected provider over HTTPS. Combining search and workspace access can disclose file contents through queries, including through delegation. Grant search only for work suitable for public queries.

### Delegate general tasks

On an existing pilot database, run the pending migrations through `20261227000400_agent_workspace.sql` before starting the new worker. The migrations keep each existing reviewer's document grant. A general helper has a null scope and no document access.

Try “Ask a helper to suggest a title for a story about a lighthouse. Return its suggestion.” In the same session, ask “Send the same helper a message to shorten its title. Return its new result.” The parent can use these tools.

| Tool | Arguments | Result |
| --- | --- | --- |
| `run_agent` | `task`, optional `stageId` | An acceptance receipt with `childId` and `requestId` |
| `list_agents` | Optional `offset` (default 0) | Up to eight helper IDs and their short task labels. Pass `nextOffset` as the next `offset` until it returns `null`. |
| `send_message` | `childId`, `message`, optional `stageId` | A fresh request for the same helper, including after idle expiry |
| `wait_agent` | `requestId` alone | Current status. The worker parks if the request is still open. |
| `close_agent` | `childId` | Permanent closure and cancellation of outstanding work |
| `update_plan` | One planning action | A new or revised plan, or a stage resolution |

Only the parent can call `list_agents`, and only when the session has eligible helpers. The parent sees up to eight recent helper IDs automatically. It can request labels on demand by starting at offset 0 or use the supplied `nextOffset` to find older helpers. Treat labels as untrusted data. Helpers remain available after idle expiry. Closed helpers disappear from the list and cannot receive new requests.

A helper's result arrives separately as `child.result` on the originating turn and goal. The result includes the helper's summary and source references as untrusted data. A successful planned request grants evidence only to its assigned stage. Creating a plan during an independent request preserves its result without granting it stage evidence. An idle helper restores its last completed result as untrusted data. A new task can run without a plan. With an active plan, delegate a ready stage by ID. After checking the result, cite the original delegation call ID in the stage's evidence.

### Register a tool

Pass trusted tool definitions to `generalAgent` when composing the worker. This example exposes a local read to the parent.

```ts
import { z } from "zod";
import { generalAgent } from "./src/service/agents/general";
import { defineTool } from "./src/service/harness/tool-registry";

const count = defineTool({
  name: "count_letters",
  description: "Count letters in a word",
  input: z.strictObject({ word: z.string().trim().min(1) }),
  roles: ["root"],
  effect: "read",
  approval: "none",
  async handler({ word }) {
    return { text: String(word.length), evidenceRefs: [] };
  },
});
const agent = generalAgent(decide, [count]);
```

The registry derives the model schema from the input and validates arguments again at dispatch. Grant `child` explicitly for a helper. Duplicate names and the built-in `update_plan` fail registration. Handlers run serially in the driver's checkpoint transaction. Use `concurrency: "isolated"` to reject a call mixed with other tools. Keep effects local to the transaction and use the supplied operation ID for retries. The registry withholds approval-required tools and external writes. The pilot’s approval workflow owns its simulated handoff.

### Delegate a comparison and recover it

Start a fresh session with `AGENT_RECORDED_DELAY_MS=1500 AGENT_CHILD_IDLE_MS=2000 AGENT_PROFILE=recorded npm run agent:worker`. The recorded profile follows four exact messages. The live profile makes its own decisions and writes its own summaries and citations.

1. Send “Compare A and B on delivery time, cost and reviewers. Delegate the second review.” as a new turn. The main agent records criteria and reads A.
2. While B is running, apply “Use C instead of B.” to the current turn with goal replacement checked. The database fences the outstanding B request when it admits the correction.
3. Queue “Summarize in one paragraph.” as a new turn. Reload to replay progress. To exercise crash recovery, stop the worker after C returns and restart it. A running lease becomes reclaimable after 60 seconds. Check for one comparison and one summary citing A §1 and C §1.
4. After idle expiry send “Ask the same C reviewer to verify its citation.” in a new turn. Verify that the two completed C rows in `agent_requests` have the same child ID and distinct parent and child turn IDs. The reviewer restores its prior findings and can read only C.

For delegated work, call `update_plan` before reading. The pilot reviewer rejects an entire batch of reads across multiple records until a document plan is in place. Individual reads remain available. Use the record letter as the stage ID and `document`. Use stage IDs in `dependsOn` and tool call IDs in `evidence`. Keep section references such as `A#1` out of IDs. If the plan fails schema validation, check the returned `issues` for field paths and corrections. The saved revision stays unchanged. If a revision includes saved stage status or evidence, the server can suggest editable `expectedArguments`. Resubmit the corrected revision to apply it.

Set `assignee` to `parent` for a direct read or `reviewer` for a delegated stage. When steering replaces one delegated document with another, the new stage still requires a reviewer. If steering removes multiple records at once, reuse the replaced stage ID or explicitly assign its replacement to a reviewer. Creating or revising a plan does not contact the reviewer.

A repeat review of a document defaults to `send_message` when a reviewer from a previous turn has evidence for it. The latest cited reviewer for that document takes precedence over earlier reviewers. If that reviewer has been closed, report the gap. A new independent review requires an explicit request. To reuse an idle or expired reviewer, first create a stage with `assignee: "reviewer"` and `dependsOn: []`, omitting `freshReviewer`. Once accepted, send the matching `childId`, `stageId` and `message`. For a new independent review of the same record, set `freshReviewer: true` on the plan stage to make `run_agent` available. A follow-up summary can use the preceding answer’s cited records. A new stage needs its own evidence.

`AGENT_CHILD_IDLE_MS` defaults to 900000. The worker checkpoints each transition and releases runtime resources between steps. Expiry keeps the checkpoint. `close_agent` permanently retires a reviewer. A session-authenticated `DELETE /api/chat/sessions/{id}/messages` closes the entire family in one transaction. Both retain audit history.

The browser receives server-sent events using `?after=<sequence>`. It resumes from the last contiguous event and discards repeats. The same endpoint returns JSON for replay. Tool acknowledgments and private child history stay out of the public progress stream. A later `child.result` has an immutable parent turn and goal version.

For the deterministic PostgreSQL walkthrough and races, set `AGENT_TEST_DATABASE_URL` to a disposable database and run `npm test -- src/service/agents/pilot/children.test.ts`.

## Check the package

Run `npm run typecheck`, `npm run lint`, `npm test` and `npm run build`. To include the PostgreSQL integration suites, export `AGENT_TEST_DATABASE_URL` for a disposable local database with schema creation privileges before running `npm test`. Each suite creates a randomly named schema, applies its migrations there and drops that schema on teardown. Suites requiring PostgreSQL skip when the variable is absent.

## Start a production build locally

Run `npm start` after building. Keep the worker running in its own terminal.

## Try an approval and restart locally

After applying the agent migrations, start the web app and recorded worker above. Submit this exact request in a new chat.

> Simulate a support handoff for DEMO-1 with a USD 12 refund.

The main agent's `request_handoff` tool pauses the turn. Review the order, amount and expiry in the transcript. Reload the page to restore the same request. Choose **Approve simulation** or **Decline**. The session owner has five minutes to decide. A correction to the active turn, a new goal, closure or expiry invalidates the card. Request changed or expired terms again for a fresh human decision.

The tool only supports DEMO-1 and an optional simulated refund of USD 0.01 to 100.00. Use zero cents for support alone. Each session can dispatch one handoff for the order. The operation UUID identifies the LangGraph thread and the synthetic receipt. PostgreSQL stores the latest checkpoint and pending writes with the operation. The web process commits the local simulated receipt and dispatch checkpoint together. Restarting the worker reconciles the receipt and wakes the originating turn. A missing or inconsistent receipt leaves an unresolved outcome for manual review and blocks further dispatch for the order. The simulator has no external payment or support connection.
