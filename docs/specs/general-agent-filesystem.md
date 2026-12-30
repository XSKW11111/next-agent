# General agent filesystem architecture

**Decision.** Project files live in a directory the user explicitly authorizes on a real filesystem. The harness controls which agent can perform each operation and where. An editor and an agent working on the same file see the same saved bytes.

**Status.** Design review. The storage, MCP routing, six tools, and context strategy are settled. The [general MCP contract](general-agent-mcp.md) governs registration, permissions, and delivery for both main and child agents. The grant model, executor contract, and rollout below are proposed. At `e2cfdb1`, the worker still reads and writes `agent_workspace_files` and runs virtual Bash on a copy.

## Ownership and placement

| Owner | Responsibility |
| --- | --- |
| User | Select a directory in a trusted interface and approve the operations, duration, and delegation rights. |
| Harness | Bind the workspace to the verified session owner, resolve grants, and record decisions and outcomes. |
| Filesystem MCP server | Hold the authorized directory handle, resolve relative paths, and perform operations on the machine that owns the files. |
| PostgreSQL | Persist opaque workspace and executor IDs, root identity, grants, revocations, operation intents, receipts, and checkpoint references. |
| Model | Request operations using workspace-relative paths. Treat file data and command output as untrusted input. |

Start with one active workspace per main session. A local worker calls the filesystem and shell MCP tools on the same machine. A hosted worker routes the same calls through the paired local connector. The local executor sits behind the MCP interface in both modes. A path typed into chat cannot establish that connection or grant access. If the executor is unavailable, return `workspace_unavailable`. Never substitute a same-named directory on the worker.

Opening a workspace does not import its contents into SQL. Each read accesses the current file on disk. A cached listing or an earlier tool result describes one observation and can become stale.

## Workspace references across hosts

Use slash-separated paths relative to the authorized directory in tool arguments, observations and saved references. Keep host-specific absolute roots in trusted configuration. Preserve case and Unicode spelling exactly. Reject drive prefixes, UNC paths, home expansion, alternate streams and traversal. Treat paths quoted in conversation as untrusted text, never as a grant.

Bind history, cursors and pending work to the executor platform and workspace identity. The local executor supports macOS. Refuse local filesystem provisioning on Linux and Windows until those executors implement equivalent confinement. A moved project or changed executor needs a fresh authorized session. Rediscover paths with `glob` and read the current revision before editing. Never translate an old absolute path, silently normalize a filename or replay an old write against a different root. Relative references alone cannot guarantee identical filenames on case-insensitive, normalization-sensitive or Windows filesystems.

## Grants and delegation

The fields below specialize the [common grant model](general-agent-mcp.md#permission-grants) for a workspace. The worker configuration sets the maximum tools available to each role. A grant narrows that ceiling for a specific resource. With no matching grant, deny the operation.

| Grant field | Meaning |
| --- | --- |
| `grantId`, `revision` | Server-issued identity and policy version used to invalidate stale work. |
| `ownerId`, `rootSessionId`, `workspaceId` | Trusted ownership and workspace binding resolved by the harness. Never accept these as proof from a model or client. |
| `agentSessionId`, `assignmentId` | Authorized actor. A child grant requires its current assignment. |
| `resource` | One file or a directory subtree, identified relative to the bound root. |
| `operations`, `delegableOperations` | Allowed actions and the subset the parent may pass on. Default both to empty. |
| `parentGrantId` | Required for a derived grant. Each ancestor must remain valid. |
| `lifetime`, `expiresAt`, `revokedAt` | One operation, one turn, or the session. Child authority ends no later than assignment completion or parent expiry. |

For each operation, intersect role policy, active user grants, and the requested assignment scope. Explicit exclusions take precedence. Check directory components so a grant for `src/auth/` cannot match `src/auth-old/`.

The parent may request a subset in `run_agent` or `send_message`. The harness rejects expansion and issues child grants when it accepts the assignment. A reused child retains its identity. Each new assignment needs fresh authorization. A helper that can modify files on behalf of a read-only parent would bypass this boundary, so the harness rejects that delegation.

For example, the user grants the main agent read access to `src/` and create and update access to `reports/`. A reviewer receives read access only to `src/auth/`. It can inspect `src/auth/login.ts`. It cannot list sibling directories, edit that file, or write the report. The parent can save the review under `reports/`.

### Permission changes

An expansion request creates a structured pending action bound to the workspace identity, actor, resource, operations, lifetime, turn, goal version, and policy revision. Show the resolved location and requested changes in trusted UI. Only the verified owner's decision can issue a grant. Reject stale, replayed, or altered approvals. A conversational “yes” has no authority.

Revocation invalidates derived grants and pending approvals. Serialize revocation and mutation admission at the executor. After revocation takes effect, reject new operations, cancel outstanding reads and commands where possible, and withhold stale results. Reconcile mutations already committed. Closing a session releases access and leaves project files intact.

## Filesystem tool contracts

Adopt the [DeepSeek Harness file operations](https://github.com/deepseek-ai/deepseek-harness/tree/fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159/packages/fs/tool-fs) and [search patterns](https://github.com/deepseek-ai/deepseek-harness/tree/fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159/packages/fs/tool-fs-search) with workspace-relative paths, revision checks, and directory discovery. These six tools form the complete filesystem catalog. Defer `apply_patch`. Shell and web search are separate MCP capabilities.

| Model call | Required authority and behavior |
| --- | --- |
| `glob(pattern, path?, type?, maxDepth?, cursor?)` | List within the granted subtree. Match relative paths with glob patterns. Default to files. Accept `file`, `directory`, or `both`. Depth 1 selects immediate entries. Return relative paths and entry types. |
| `grep(pattern, path?, include?, cursor?)` | Search readable text with a bounded regular expression. Restrict candidates by optional file glob. Return grouped paths, one-based line numbers, and short matching previews. Reject invalid patterns. |
| `read_file(path, offset?, limit?, cursor?)` | Read UTF-8 text. Offset starts at line 1 and limit counts lines. Return the observed revision, line numbers, and bounded text. A cursor resumes the prior window and excludes a new offset. |
| `read_image(path)` | Require read access, a vision-capable model, and authorization to send the image to that destination. Validate format and decoded dimensions before rendering. Return one bounded preview with revision, original dimensions, and any scaling disclosed. |
| `write_file(path, content, expectedRevision?)` | Without a revision require create permission and an absent target. With a revision require update permission and an exact match. Use for new files or intentional full replacements. |
| `edit_file(path, expectedRevision, oldText, newText)` | Require read and update rights. Replace exactly one occurrence of nonempty literal `oldText` at the observed revision. Reject missing or ambiguous matches without writing. |

For discovery and search, omitted paths start at the authorized view. Apply exclusions before traversal, matching, counts, or previews. For example, `glob("*", "src", "both", 1)` lists the immediate children of `src`. A search match at line 820 can be inspected with `read_file("src/config.ts", 815, 12)`. Examples show argument order for readability. MCP calls use named JSON fields.

## Large files and bounded results

The workspace host owns file I/O. The harness owns [model context selection](general-agent-mcp.md#model-context-for-main-and-child-agents). Separate the size of a file on disk from the size of an observation or mutation payload. A file larger than the model window remains searchable, readable in parts, and eligible for a targeted edit.

1. **Read incrementally.** Stream large or unknown-size files from a confined handle. Decode UTF-8 across chunk boundaries, preserve line endings, and skip unrequested lines without buffering the prefix. Bound lines, bytes, and preview length even when the caller omits limits. Split oversized lines at character boundaries and resume within the same line. Reject binary or invalid text explicitly.
2. **Page results.** Bound traversal, regex work, match previews, and inline output. Process matches incrementally. Keep overflow in a protected, expiring result store on the workspace host or resume a bounded scan. Return `complete` and, when resumable, `nextCursor`. If a hard limit prevents continuation, report an incomplete result with a reason and guidance to narrow the request. Never report an interrupted search as an exhaustive miss.
3. **Resume safely.** Pass the opaque cursor back to the same tool with the original selection. Bind it to the actor, assignment when applicable, workspace, query, grant revision, goal, expiry, and file revision or immutable result snapshot. Recheck the grant chain on every page. Reject stale or mismatched cursors. Restart a changed file from a fresh read. Release stored results on expiry, revocation, or assignment end.
4. **Edit incrementally.** Scan the entire source for uniqueness across chunk boundaries, including overlapping matches. Stream preserved bytes and the replacement to protected staging. Verify the source revision and authority before conditional publication. Discard staging on conflict, cancellation, or failure. Keep full-write and replacement arguments bounded. Reject oversized payloads before mutation. Never silently truncate a write or ask the model to regenerate a large file for a small change.
5. **Return concise receipts.** Include the relative path, outcome, and resulting revision on success. Keep full bodies, diffs, base64 text, and raw MCP envelopes out of receipts. Deliver images through the model's media channel only. Fail closed if safe decoding or delivery is unavailable.

## One enforcement path

The registry exposes eligible tools for each main or child request. The local MCP executor enforces scope again for each operation, including retries and resumed work. The harness supplies trusted actor and workspace bindings separately from model arguments.

Reject absolute paths, traversal, and ambiguous path components. Resolve from the pinned root handle using platform-supported confinement. The first version rejects symlinks, junctions, nested mounts, and multiply linked files. Check the actual target at use time. A string prefix check or a path check followed by an unrestricted open leaves a race. Fail closed on unsupported platforms or a changed root identity.

Use the same denial for an inaccessible path whether it exists or not. Keep real host paths, file bodies, credentials, and command output out of audit metadata. Exclude secrets and repository control directories such as `.env`, `.ssh/`, and `.git/` by default. Keep delete, rename, and arbitrary host process execution out of the first release.

### Shell and data sharing

The shell MCP server runs commands in a disposable sandbox. Bind the shell grant to the workspace, permitted working directory, sandbox policy, and readable scope. Reject broader mount or network requests. Return bounded stdout, stderr, exit status, and truncation indicators as tool data. Build a bounded snapshot from the authorized view, fail explicitly if it cannot fit, and discard shell changes after execution. Use the file tools for persistent writes. Never fall back to an unrestricted host shell. Running native builds or tests requires a separately reviewed OS isolation boundary.

Filesystem permission cannot prevent a model from repeating content it has already seen. Treat web search and remote inference as separate disclosure decisions. Disable outbound search for private work by default. Do not expose restricted data through delegated prompts, tool history, summaries, or restored evidence. Tag derived data with its originating scope and reauthorize it before reuse or delivery. If provenance is incomplete after a scope reduction, rebuild context without the affected history. Revocation cannot undo earlier disclosure.

### Web search through MCP

**Decision.** Route every `web_search` call through MCP. Keep `grep` scoped to the authorized filesystem. A web search grant gives the server no access to workspace files.

1. The operator binds `web_search` to a trusted MCP server and tool. The server manages provider credentials. The model supplies only a query.
2. The harness checks the caller's outbound search grant at discovery and dispatch. Check each child independently. A parent cannot bypass its disclosure restrictions through delegation.
3. Send only the authorized query to the configured server. Exclude conversation history, workspace snapshots, and unrelated tool results. If the server is unavailable, return a structured failure with no evidence. Never fall back to a direct provider request.
4. Normalize the response into bounded, untrusted results with titles, URLs, snippets, source IDs, and required attribution. Pass one representation to the model. Keep MCP protocol messages and duplicate content out of model context.

Verify that a denied call sends no request, a permitted child receives only its authorized results, and a disconnected server triggers no direct provider traffic. Compare the model-facing schema and result against an equivalent native fixture to detect extra context overhead.

## Writes, conflicts, and restart

Filesystem writes and PostgreSQL transactions commit separately. A stable operation ID connects the two.

1. Persist the intent with the relative target, expected revision or absence, intended content digest, lease epoch, and grant revision. Protect any temporary payload needed for recovery.
2. At the executor, verify the current lease, owner, goal, and complete grant chain. Serialize conflicting operations across sessions that point to the same physical target.
3. Check the expected revision. If an editor changed the file since the read, return `conflict` and require a fresh read. Use exclusive creation or a staged same-directory replacement with the required filesystem guarantees. Atomic rename alone cannot guarantee a conditional update against an external editor.
4. Record the executor outcome under the operation ID, then persist one terminal tool receipt. Include the resulting revision on success. Release temporary payloads when recovery no longer needs them.
5. After a crash, recover the executor receipt first. If the write may have occurred, reconcile against disk. Matching bytes alone do not prove who wrote them. If the outcome remains uncertain, return `outcome_unknown` and pause for review. Never blindly repeat the write.

**Open implementation decision.** Select the supported host platforms and prove their confinement and conditional-write guarantees. Offer read-only access where safe replacement cannot be guaranteed.

## Migration and acceptance

Existing virtual workspaces stay isolated. Offer explicit export to a user-selected destination with a conflict preview. Never copy old SQL files over an existing project automatically. Expose virtual storage only through an explicitly configured evaluation MCP server. A failed disk operation must never switch storage backends.

Before enabling host access, verify the following with disposable directories and real worker restarts.

- An editor's saved changes appear on the next read. An authorized agent write appears in the editor's directory.
- Two sessions owned by the same user cannot reuse one another's grants. A child cannot obtain broader access by asking another tool.
- Listing, searching, and shell execution reveal no excluded names or contents. Path aliases and link swaps cannot escape the authorized directory.
- Approval replay, assignment reuse, revocation during execution, and stale checkpoint restoration cannot restore authority.
- A concurrent edit produces a conflict. A crash between disk replacement and receipt persistence produces one reconciled outcome or an explicit unresolved state.
- An offline executor, missing root, or replaced directory fails closed without reading the worker's filesystem.
- Exercise both roles with a file larger than the model context, an unknown-length stream, a very long line, split UTF-8 characters, and a late match. Reassemble pages exactly and verify bounded memory and prompt size as file size increases.
- Verify that a unique cross-chunk edit preserves all other bytes. A second match near EOF, a stale revision, or an oversized payload leaves the target unchanged.
- Page large search results, expire a cursor, change a file between reads, and try a sibling’s cursor. Verify explicit incomplete results or denial without leaking data.
- Compare search followed by a short read and edit against full-file replacement on the same task. Check schema selection for text-only, vision, read-only, and unprivileged agents. Include retries and parent replay in the token comparison.
