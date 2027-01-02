# General agent overview

The general agent runs conversations that can span several model decisions, tool calls and delegated tasks. An application supplies the instructions and capabilities for its use case. The same runtime can answer a question directly, organize a longer task or ask a helper to investigate part of it.

## How a request moves through the system

1. The chat API checks session access and records the message. A worker can continue after the browser disconnects.
2. The worker prepares relevant conversation history, the current task and the tools available to that agent. The model can return text or request tools.
3. The harness validates requested actions and records their outcomes. A tool result becomes context for a later decision.
4. The application determines how to publish the answer. General chat preserves the model’s response by default. Applications with additional requirements can apply their own checks.
5. The client reads progress and the final answer from the session. Reconnecting resumes the event stream.

## Collaboration and tools

The main agent can delegate a task and continue working. Acceptance means the task was scheduled. A separate result tells the main agent what the helper found. Helpers can be reused across turns in the same session. Each assignment has its own scope.

Optional tools include filesystem access, virtual shell commands and web search. Configuration determines which tools are available to the main agent and its helpers. The current local filesystem integration uses MCP on macOS. The virtual shell has a separate temporary workspace. Web search uses a configured provider.

## Direction

The goal is a common permission model for tools across local and hosted environments. Future work includes multiple workspaces per session, additional operating systems and history that can be revalidated when a user switches devices. These features are planned.

See the [project README](../README.md) for setup and current limitations.
