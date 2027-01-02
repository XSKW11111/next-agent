# General agent MCP architecture

**Decision.** The main agent and every child use the Model Context Protocol (MCP) for filesystem, shell, and web search tools. The harness owns the agent loop and authorization. Servers execute authorized operations. The same contract applies to additional MCP integrations.

**Status.** Target architecture for review. At `e2cfdb1` these tools still run through built-in adapters. Transport choices, grant lifetimes, and migration steps below are proposed.

## Ownership and routing

| Capability | Execution boundary | Required authority |
| --- | --- | --- |
| Planning, child lifecycle, approvals, and recovery | Native harness | Session ownership, active turn, assignment, and goal checks |
| `glob` | Filesystem MCP server on the workspace host | List within the granted view |
| `grep`, `read_file` | Same filesystem server | Read matching files within scope |
| `read_image` | Same filesystem server | Read the image and permit delivery to a vision-capable model |
| `write_file`, `edit_file` | Same filesystem server | Create or update on the target, plus read for edits |
| `execute_command` | Shell MCP server on the workspace host | Explicit execution grant and authorized readable view |
| `web_search` | Configured search MCP server | Outbound search grant and permitted query data |
| Additional MCP tools | Explicitly registered server | Reviewed schema, effect policy, and resource grant |

A server may implement multiple tools. Each tool has an independent policy. The [filesystem specification](general-agent-filesystem.md) governs disk access, sandbox visibility, and write reconciliation.

```mermaid
flowchart TD
    A[Main or child agent] --> B[Harness registry and policy]
    B --> C[Durable dispatcher]
    C --> D[MCP client]
    D --> E[Local MCP server]
    D --> F[Paired device connector]
    F --> G[Device MCP server]
    D --> H[Remote search or integration server]
    E --> I[Scoped workspace and sandbox]
    G --> J[Scoped workspace and sandbox]
```

- **Local harness.** The harness starts a trusted MCP server over stdio or connects to an approved service. Only the server holds the authorized directory handle.
- **Hosted harness with local files.** A paired connector initiates an authenticated outbound connection. It binds the verified owner and device to a local workspace. It forwards approved calls to the device's MCP server. The relay is an application transport. No public listener on the user's machine is required.
- **Remote services.** The harness connects to a registered MCP endpoint over authenticated Streamable HTTP. Credentials stay with the client or server that needs them. A search server receives only the authorized query.

The operator binds each server to an identity, endpoint or launch configuration, credential reference, and allowed tools. A model cannot choose a host, executable, credential, device, or workspace root. Never reroute a failed call to another server, the cloud worker's filesystem, a host shell, or a direct search provider.

## Discovery and model context

1. Initialize the connection and negotiate supported capabilities. Enumerate all pages of `tools/list`. Treat server descriptions, schemas, annotations, and output as untrusted input.
2. Bind each approved model-facing name to a unique server ID, upstream tool name, reviewed schema revision, effect class, and policy. Reject collisions with native tools. Quarantine new or changed definitions until reviewed. Refresh after reconnect or a tool-list change.
3. Select relevant tools from the caller's authorized set for each model request. Keep the full catalog and transport messages outside model context. Discovery grants no permission.
4. Validate arguments and resolve the binding again before `tools/call`. Reject stale bindings. Limit the first integration to tools. Server prompts, resources, sampling, and unsolicited requests require separate policies.

See the MCP specifications for [tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) and [transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports). The following grant and recovery rules belong to the harness.

## Permission grants

Deny access by default. Worker role settings cap what can be granted. The verified user authorizes resources and operations through a trusted interface. A tool appearing in a prompt, a server credential, or a session ID alone confers no authority.

| Stored field | Meaning |
| --- | --- |
| `grantId`, `revision`, `parentGrantId` | Stable grant identity, current policy version, and the authorizing ancestor for derived grants |
| `ownerId`, `rootSessionId`, `agentSessionId` | Trusted owner, conversation, and specific agent |
| `assignmentId`, `goalVersion` | Required for child work. Bind each execution to its originating turn and goal. |
| `serverId`, `toolName`, `schemaRevision` | Approved catalog binding. Device-backed grants also pin the device and workspace identities. |
| `resource`, `operations`, `delegableOperations` | Resource selector, permitted actions, and the subset the main agent may delegate |
| `lifetime`, `expiresAt`, `revokedAt` | One operation, turn, or session, with explicit expiry and revocation |

**Main agent.** Intersect operator policy, role ceiling, active owner grants, and executor restrictions. Explicit denials win. Authorize the resolved resource and action, including the destination of any outbound data.

**Child agent.** Start each assignment with no MCP grants. The parent may request a narrower scope in `run_agent` or `send_message`. Intersect that request with the parent's effective delegable rights and the child role ceiling. Reject any expansion. Persist the derived grant and assignment together. A child cannot delegate onward. Reusing an idle child requires a new grant decision, even if the same server connection survives.

**Approval.** Pause scope expansion or an approval-required effect as a structured pending action. Bind it to the exact actor, server, tool, resource, normalized arguments, goal, policy revision, and expiry. Show the user the affected files or outbound destination. Only the verified owner's decision can release the operation. A server prompt or chat reply cannot grant access.

**Revocation.** Revoke descendants when an ancestor expires or is withdrawn. End assignment authority on completion, cancellation, goal replacement, or closure. Invalidate stale approvals, cancel outstanding calls when possible, and suppress unauthorized late results. Recheck access before replaying stored content. Treat derived summaries and tool artifacts as scoped data too.

### Example of delegated access

A user lets the main agent read `src/`, update `reports/review.md`, and run a sandboxed command. Only reading `src/auth/` is delegable. The parent assigns a review to one child.

| Request | Main agent | Review child |
| --- | --- | --- |
| Read `src/auth/login.ts` | Allow | Allow during this assignment |
| Read `src/payments/fees.ts` | Allow | Deny |
| Update `reports/review.md` | Allow with current revision | Deny |
| Run a shell command via `execute_command` | Allow within the authorized view | Deny even on readable files |
| Send code to web search | Deny | Deny |

The parent can save the child's findings. A separate public research assignment can receive a search grant only if the user has authorized delegation of that capability. Do not mix private file context into that assignment.

## Dispatch and recovery

1. Resolve the actor from the active lease. Validate the tool, arguments, grant chain, assignment, goal, and approval. Record a stable operation ID and one immutable destination before sending anything.
2. Release the database lock before network or process work. Send the approved arguments through the MCP client. Bind trusted authorization separately through a scoped connection or authenticated connector. If the execution boundary cannot enforce the scope, deny the call.
3. At the execution boundary, verify the binding and current authority before acting. Restrict each server to its approved resources. A generic server with unrestricted host access cannot satisfy a scoped grant by promising to follow a prompt.
4. Validate the result and recheck the receiving agent's authority before delivery. Store one terminal observation per model tool call. Keep the operation ID stable across retries. A transport request ID only correlates a single exchange.
5. Deliver a child's final findings separately as `child.result` to its originating turn and goal. Validate the parent’s current access to the findings before delivery. Never treat an admission receipt as proof of execution.

| Condition | Harness behavior |
| --- | --- |
| Denied or stale request | Return a structured refusal with no evidence. Send no tool call. |
| Device unavailable before dispatch | Park eligible work with a deadline or report unavailable. Revalidate identity, grants, and goal on reconnect. |
| Safe read interrupted | Retry within existing policy only if the binding is unchanged and access is still valid. |
| Write or command may have run | Reconcile the executor receipt by operation ID. Return `outcome_unknown` if unresolved. Never blindly retry. |
| Result arrives after cancellation | Record the outcome for reconciliation. Do not revive the assignment or deliver stale data. |

Require durable executor receipts for mutating tools. MCP transport alone cannot guarantee exactly-once effects. Disable unsupported effects. Keep the model-facing result bounded and include evidence references. Prefer one validated representation when a server returns both structured content and equivalent text. Return shell stdout, stderr, exit status, and truncation indicators as tool data. Reserve the stdio server's stdout for protocol messages.

## Model context for main and child agents

Build each request from the active agent’s authorized tools, current task, and model capabilities. Use the [six filesystem contracts](general-agent-filesystem.md#filesystem-tool-contracts) for both roles. For example, a text reviewer with discovery and read grants gets `glob`, `grep`, and `read_file`. A writer may also receive authorized mutations. A child without workspace grants receives zero filesystem schemas. Recompute this selection on reassignment, resume, policy change, or model change.

- Send short, stable descriptions and only the parameters the model supplies. Omit repeated schema dialect declarations when the adapter preserves their meaning. Retain constraints needed to form valid calls. Validate the full reviewed schema at dispatch. Never send credentials, host paths, or grant chains to the model.
- Size each result against the receiving model's remaining context after reserving space for its response. Keep one bounded representation per call. Preserve call and receipt pairing when compacting history. Retain evidence references and revisions instead of replaying large bodies.
- Give children the relevant task and authorized evidence. Return concise findings and scoped source references to the parent. Reauthorize references for the recipient, who can request its own window. Do not copy child transcripts, private continuation tokens, or full search results into the parent prompt.

Measure input tokens for schemas, instructions, results, and replayed history separately from generated calls and answers. Attribute each token once per request, record cache hits and retries, and include child usage once in the root task total. Compare total tokens across all attempts divided by successful tasks alongside success rate, failures by cause, and latency. Report zero successes explicitly. Hold model, tokenizer, fixtures, and permissions constant across variants. Separate estimates from provider usage.

## Migration and acceptance

Introduce the client and catalog behind the existing tool registry. At filesystem cutover, replace `list_directory` with `glob` and `search_files` with `grep`. Require reviewed bindings for the new schemas. Never silently translate outstanding calls or widen existing grants. Remove each direct dispatch path at cutover. Disable unmapped tools. Preserve outstanding operation destinations until reconciled. Keep the existing agent loop and native orchestration.

Before release, exercise local and hosted routes with real MCP servers and disposable workspaces.

- Verify that two children of the same parent receive different tool lists and cannot use each other's grants or stored results.
- Deny a forged call even if the tool was visible before revocation. Verify that no server invocation occurred.
- Reconnect a device after a goal change and after replacing the selected directory. Reject both stale operations.
- Drop the connection after a disk write and before its response. Recover one receipt or report uncertainty without repeating the write.
- Verify that a shell cannot see excluded files and a search server receives no workspace data or credentials unrelated to its operation.
- Replace a registered schema or collide with a native name. Confirm that discovery cannot silently expand authority.
- Compare equivalent model requests before and after migration. Check for duplicate outputs, protocol envelopes, and unrelated schemas.
