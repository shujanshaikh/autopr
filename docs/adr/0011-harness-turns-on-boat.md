# ADR 0011: Claude Code and Codex Turns on Boat

**Status:** Accepted. Supersedes ADR 0002 §1–2 and the computer-use parts of §3, ADR 0003 §1 (Session transport), §3 (in-task cancellation and persistence), §4, §5 (tool execution and sub-agents), ADR 0004 §1–2 and the subscription parts of its context, and the token and tool-count inputs of ADR 0009.

## Context

Autopr ran its own model loop: AI SDK `streamText` over ChatGPT Codex and SuperGrok subscription logins, with our own system prompt, tools, step controller, compaction, sub-agents, and computer-use tool. Holding a user's subscription token on a server to run a hosted agent is outside those vendors' terms, and keeping parity with the vendors' own coding agents was a losing race. Boat runs Claude Code and Codex inside any sandbox through its integrated-agents API, and both harnesses already own the loop, tools, context management, and conversation state.

## Decisions

### 1. Every turn runs Claude Code or Codex through Boat, on the user's API key
- A thread picks a harness (`claude-code` or `codex`) and a model from Boat's public catalog (`GET https://boat.dev/api/provider-models`, cached 10 minutes, `apps/web/src/lib/harness-catalog-server.ts`). Only API-key credentials are offered; subscription logins are gone. Stored `openai-codex` reads as `codex`, stored `xai` reads as no selection, and stored `ultra` effort reads as `max` (`packages/backend/convex/lib/projectSettings.ts`).
- Keys live in WorkOS Vault under the `harness-keys` scope and never reach a browser (`apps/web/src/lib/harness-keys-server.ts`). They reach the VM as sandbox environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) at create or resume. The thread stores a hash of that environment (`harnessEnvHash`); when a user's keys change, the next turn stops and resumes the VM with the new environment, unless a harness conversation is still running (`replaceBoatSandboxEnv`, `packages/agent/src/sandbox/boat.ts`). Boat's `PATCH` cannot change environment, and a fork with no environment gets no keys, so forks pass the keys explicitly. The same environment sets `BASH_ENV` to the project environment file (`/home/user/.autopr/env`), so every shell the harness starts, login or not, loads the project's saved variables the way the old tool wrapper did.
- One VM per thread is unchanged. Side threads prompt their parent's VM in a conversation of their own.

### 2. The harness owns the conversation
- The thread stores Boat's `conversationId`; each turn continues it, so history, compaction, and tool context are the harness's. A machine change clears it. A new conversation on a thread with history gets a note pointing at the `thread_read` tool instead of a replayed transcript (`newConversationNote`, `apps/web/src/lib/agent-turn-start-server.ts`).
- Instructions reach the harness through its own files: the turn writes `~/CLAUDE.md` importing the repository's `AGENTS.md` and `CLAUDE.md`, and links `~/AGENTS.md` to it, because the harness's working directory is `/home/user`, not the repository (`harnessHomeCommand`, `packages/agent/src/harness/turn-machine.ts`). Drive instructions, skills, workspace setup, and the turn snapshot are prepared as before. Per-turn context (Pilot rules, machine, GitHub, CI, roster, attachments) goes in an `<autopr_context>` preamble on the prompt (`apps/web/src/lib/harness-prompt.ts`).

### 3. Boat events become the same UI chunks
- The worker posts the prompt (`POST /sandboxes/{id}/prompt`), records `harnessPrompt` (prompt ID, assistant message, run) on the thread, and reads `GET /sandboxes/{id}/events/stream?promptId=` as NDJSON. It always replays from the prompt's start: an event is keyed by `timestamp:id` because ids repeat, and a cursor resume misses later updates to earlier events, so folding is idempotent instead (`HarnessTurn`, `packages/agent/src/harness/events.ts`). A dropped stream retries with backoff and replays.
- Harness tools map onto the existing tool parts (`tool-bash`, `tool-read`, `tool-write`, `tool-edit`, `tool-grep`, `tool-find`, `tool-ls`); Autopr's crew tools map to `tool-crew_*`; other tools become `dynamic-tool` parts named `server.tool`; `ToolSearch` is hidden. The wire format is unchanged: `UIMessageChunk`s on the Trigger stream, R2 spill for large parts, Convex persistence through the grant, so web and mobile render harness turns with no protocol change.

### 4. The turn outlives the worker
- The harness runs in the VM, not the worker, and a running prompt keeps the VM awake. The worker persists parts every 5 seconds. Before Trigger's 60-minute limit (at 50 minutes) it hands the turn to a fresh task that resumes the same prompt (`agent-handover:<runId>` idempotency key, `handOverRunFromAgent`).
- When a worker dies, the next reconcile of the thread (someone viewing it or starting a turn) sees the failed run and starts a resume task for the recorded prompt, up to `MAX_HARNESS_RECOVERIES` (3) times (`recoverHarnessTurn`, `apps/web/src/lib/trigger-agent-run-server.ts`). The client resumes a running message by clearing its parts and replaying the new run's stream from chunk 0 (`useTaskRunResume`). Recovery is lazy: an unviewed thread whose worker died stays live until someone opens it.
- Stop interrupts the Boat conversation (`POST /interrupt`) in addition to cancelling the run. A stop mid-turn fails the prompt on Boat's side, which the worker records as a stop, not an issue.

### 5. Autopr features are tools on one MCP server
- `POST /api/mcp` is a stateless JSON-RPC MCP server (`packages/agent/src/mcp.ts`, `apps/web/src/routes/api/mcp.ts`). Each machine gets a random token whose hash is on the machine's thread (`mcpTokenHash`); the token sits in `~/.config/autopr/mcp-token` and is registered with `claude mcp add --scope user --transport http` and a marked `[mcp_servers.autopr]` block in `~/.codex/config.toml`. The URL comes from `AUTOPR_APP_URL`, falling back to `VERCEL_PROJECT_PRODUCTION_URL`; without one, turns run without the tools.
- Tools: `thread_read` (the thread or a side thread as the user sees it); `delegate_task` and `task_wait` when sub-agents are on; and the `crew_*` tools for Pilots. A read task runs as a second conversation on the same VM. A write task runs on a fork at the current HEAD with the user's keys, and `task_wait` applies its diff with the same 3-way fallback as before (`applyForkChanges`, `packages/agent/src/fork.ts`), then deletes the fork. Task IDs are HMAC-signed with the machine token, so a harness cannot wait on another machine's task. Input schemas are always top-level objects and numbers use `Schema.Finite`, because Claude Code rejects the whole tool list otherwise.

### 6. Utility text and reviews use the harness too
- Titles, branch names, commit messages, and pull request text run the catalog's utility model in a throwaway conversation on the thread's VM (`generateHarnessText`, `apps/web/src/lib/harness-text-server.ts`). Before the VM exists they fail with `ThreadMachinePreparing` (HTTP 409), and callers fall back as they did for a missing login.
- The PR review agent runs on a fork of the thread VM that checks out the PR head detached, so a review never touches the thread's working tree (`reviewOnFork`, `apps/web/src/lib/pr-review-agent-server.ts`).

### 7. Removed with the loop
- The ChatGPT and Grok logins (`packages/chatgpt`, `packages/grok`, their routes, and the `codexCredentials` table), the system prompt, step controller, tool wrappers and repeated-tool-loop detection, compaction, automatic model selection, the `computer` tool and its desktop automation, demo recordings, and the Trigger Session transport. The desktop and terminal viewers stay (ADR 0002 §3–4); a harness can still drive the desktop through its shell.
- Fields stored documents still carry (`demoEnabled`, `computerUseEnabled`, `autoModel`, `planningModel`, `triggerSession*`, `currentRunTransport`, `agentSessionPersistenceTokenHashes`, `recordingArtifacts` rows) stay optional in the schema; nothing writes them.
- Run metrics keep their shape, but Boat reports no token counts, so `inputTokens` and `outputTokens` are 0 and the scorecard shows tokens per call as unknown; file reads, edits, and tool errors are counted from the mapped parts (`apps/web/src/lib/harness-metrics.ts`).

### 8. Boat stays the runner until a trigger says otherwise
- A three-model review compared Boat's integrated agents with our own runner in the VM. That runner would use the official Claude Agent SDK and `codex app-server`, as T3 Code does. All three reviewers chose to keep Boat and switch a provider only on evidence. The deciding fact is that only a running Boat agent prompt pushes back a sandbox's auto-stop deadline. Detached commands and services do not ([auto-stop](https://docs.boat.dev/long-running-tasks/auto-stop)). An own runner would therefore need its own VM-lifetime management to keep "the turn outlives the worker", plus a sweep for VMs left running.
- Switch one provider to an own runner when any of these happens:
  - that provider's turns through Boat lose or duplicate output, or lose tool detail, in ways the event fold cannot fix;
  - a Boat harness update breaks the mapping even with pinned versions;
  - real token and cost reporting becomes a requirement;
  - a vendor feature Boat does not pass through becomes necessary.
- The smallest such runner:
  - a pinned, bundled Node file in the setup snapshot, started as a detached command per turn with the keys in that command's environment;
  - monotonic NDJSON read by byte offset;
  - interrupt and steer as short commands;
  - the same `/api/mcp` registration;
  - a bounded TTL extension during the turn.
- From T3 copy only the SDK message mapping and the app-server framing. Leave approvals, plan mode and history import.
- The worker reaches Boat only through `promptHarness`, `harnessEvents`, `harnessPromptStatus` and `interruptHarness`. A second runner replaces those four functions and nothing else.

## Consequences

- Autopr no longer maintains a model loop or provider transports; harness upgrades arrive through Boat.
- Turns cost the user's own API usage, with no subscription token held on our servers.
- Codex runs through the same path, but at the time of writing only Claude Code turns were verified live.
- Write-task forks orphaned by a harness that never calls `task_wait` are not collected; they auto-stop on Boat's idle timer.
