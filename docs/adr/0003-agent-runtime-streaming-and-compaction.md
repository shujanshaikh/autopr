# ADR 0003: Agent Runtime, Durable Streaming, Tools, and Compaction

**Status:** Accepted

## Context

Agent turns can run for up to an hour across serverless web routes, Trigger.dev workers, Convex subscriptions, and both web and mobile clients. Streams must reconnect seamlessly without duplicating content, long threads must compact safely within model context windows, and concurrent tool calls must not corrupt shared sandbox state.

## Decisions

### 1. Decoupled POST trigger and indexed GET stream transport
- Starting a turn via HTTP POST only creates a Trigger.dev task run (with a 2-hour `AGENT_IDEMPOTENCY_KEY_TTL` covering the 1-hour max run duration) and returns its run ID. Both web and mobile consume all assistant chunks—including the initial connection—from the indexed GET stream endpoint so serverless hosts like Vercel never hold long-running agent requests open (`apps/web/src/lib/trigger-chat-transport.ts`, `apps/web/src/lib/trigger-agent-contract.ts`).
- Task runs are the default cross-client transport; durable Session transport is kept only until an already-active session turn settles (`apps/web/src/components/thread/thread-chat.tsx`). Session-input appends retry failed/timed-out/500 attempts up to 4 times reusing one `X-Part-Id` for Trigger.dev idempotency, with `redirect: "error"` (`apps/web/src/lib/trigger-session-append.ts`).

### 2. Stream settlement, finish barriers, and reconnect semantics
- **Finish-chunk ordering barrier:** `agent-ui-stream.ts` strips the upstream `finish` chunk and emits a replacement `finish` only after final usage metadata is computed and persisted on the same ordered stream. On the route side, `trigger-agent-stream-server.ts` ends the client stream on that first `finish` chunk, closes Trigger.dev's upstream read immediately, and settles Convex afterward; if the stream closes without `finish`, it settles only when the run is gone or completed.
- **Unbounded reconnects & `EmptyRead`:** Durable runs settle authoritatively through the stream route, so `packages/shared/src/run-stream.ts` and `TriggerChatTransport` default to unbounded retries (stopped via interruption or non-retryable HTTP status). Partial EOF after chunks reconnects immediately; a 2xx response closing with zero chunks (`EmptyRead`) backs off exponentially without incrementing error exhaustion or logging.
- **Protocol repair and duplicate prevention:**
  - `UIMessageStreamProtocolTransport` synthesizes missing `text-start` chunks and defers `text-end` until the next part or flush so mid-part durable resumes and late provider deltas do not trigger fatal AI SDK protocol errors (`apps/web/src/lib/ui-message-stream-protocol.ts`).
  - `agentStream.ts` aborts its input chunk stream explicitly in `Stream.ensuring` because AI SDK's `readUIMessageStream` does not cancel its input on error (`apps/mobile/src/lib/agentStream.ts`).
  - Mobile seeds `parts: []` (ID only) on screen-level indexed reconnects, and web skips `resumeStream()` when the latest assistant message already has persisted parts, preventing chunk-0 replay from duplicating UI content. On session stream errors, web rewinds Trigger's `lastEventId` to the last persisted turn boundary and strips only the unpersisted tail.
  - `useChat`'s `onError` never re-throws so errors do not escape route boundaries, and `trigger-session-reconnect.ts` checks `isSessionLive() && !isTurnCompleted()` even when `resumeStream()` resolves cleanly.
- **Monotonic merge:** `mergePersistedAssistantParts` keeps whichever of live stream or Convex persistence is more complete, preventing UI flicker while persistence catches up (`packages/shared/src/assistant-parts.ts`).

### 3. Single-attempt tasks, cancellation, and persistence authority
- `agentTask` uses `retry: { maxAttempts: 1 }` because retrying a whole task would replay already-delivered UI chunks; transient LLM errors retry inside the run (`apps/web/src/trigger/agent.ts`).
- Binding the turn's `AbortController.signal` to `Stream.toReadableStreamWith` ensures stopped or failed pipes never persist partial responses.
- Trigger.dev marks `CANCELED` runs as both completed and failed and may invoke `onFailure` on abort; user-requested stops are excluded from run-issue reporting (`apps/web/src/lib/trigger-agent-run-server.ts`, `apps/web/src/trigger/agent.ts`), and `onCancel` closes the stream and settles the run reliably within Trigger's cancellation timeout.
- Every run-ending writer goes through `endRun` in Convex so `gitStatusInvalidatedAt` is consistently updated (`packages/backend/convex/lib/agentRun.ts`). Task-level errors pass `replaceSameRun: true` so the task's root exception overrides Trigger's generic realtime failure wrapper without letting older runs overwrite newer state (`packages/backend/convex/threads.ts`).
- `upsertIncomingAgentSessionMessagesInternal` ignores incoming `role === "assistant"` messages because AutoPR has no browser-executed tools and server-persisted assistant rows are authoritative (`packages/backend/convex/messages.ts`).

### 4. Prompt caching, compaction, and context-overflow retries
- `BuildSystemPromptOptions` carries only thread-stable inputs so the cached prefix (tools + system prompt) stays byte-identical across runs; volatile per-run context goes into the leading setup-context message (`SETUP_CONTEXT_MESSAGES = 1`), which compaction keeps verbatim (`packages/agent/src/system-prompt.ts`).
- Verification is part of the cached prompt, not a setting: reproduce a bug first and show the failing output, add or update a focused test that fails before the change and passes after it when the repository has a test setup, run the repository's checks, and save browser screenshots of UI changes in the thread's own `.autopr/artifacts/<threadId>/` (`threadArtifactsDir`, `packages/shared/src/workspace-artifacts.ts`). Shared-checkout threads share one working tree, so the directory is per thread; its path goes in the per-run environment block, keeping the cached prompt identical across threads. The computer tool only returns screenshots to the model, so the files come from a headless browser run through `run`. The per-turn workspace setup command writes a `*` `.gitignore` into `.autopr/artifacts/` when none exists, so Git status, diffs, staging, and worktree removal ignore it (`packages/agent/src/workspace-setup.ts`).
- Project instructions are byte-capped on the sandbox host via `head -c` before transfer and fail closed on non-missing read errors (`packages/agent/src/project-instructions.ts`).
- Long threads compact using incremental checkpoint summaries plus a verbatim recent tail and tool-output pruning (`apps/web/src/lib/agent-context-compaction.ts`). Because AI SDK 7 carries a step's `messages` override into later steps, both compaction and `createAgentStepController` rebuild from full history (`[...initialMessages, ...responseMessages]`) each step (`packages/agent/src/step-controller.ts`).
- Context-overflow middleware buffers leading control chunks until the first model output part arrives so pre-output overflows transparently retry with harder compaction, while passing all non-overflow provider errors untouched so AI SDK's retry policy still classifies them.
- Persisted `reasoning` parts retain `providerMetadata` (reasoning item ID and encrypted content) for multi-turn replay (`apps/web/src/lib/chat-messages.ts`).

### 5. Tool execution, locking, and message storage
- **Elevated tool limits:** `SANDBOX_TOOL_LIMITS` raises `run` timeout to 10 minutes and output caps to 50 KiB (above Sandbox SDK's 30s / 16 KiB defaults) (`packages/agent/src/tools/index.ts`).
- **Process scoping & file locks:** Background process names are prefixed with a hash of `(workDir, cacheKey)` (using `-` for literal and `_` for hashed >128-char names to avoid collisions), while foreground output replays stay unscoped. `FileWriteLocks` serializes `write_file`/`edit_file` per `(sandboxId, posix.resolve('/workspace', workDir, path))` across every tool set in the runtime because Sandbox SDK rewrites whole files.
- **Deferred sub-agent binding:** Trigger chat tasks construct tool definitions before resolving the run's model, so the sub-agent tool starts unbound and refuses calls until `makeAgentTurn` binds its runner (`apps/web/src/lib/agent-turn.ts`).
- **Read-time tool-part adaptation & accounting:** Persisted threads hold both legacy and Sandbox SDK parts; `packages/shared/src/sandbox-tool-parts.ts` adapts SDK parts onto legacy UI shapes at read time, intentionally returning `null` for `write_file` inline diffs (deferring to Git diff). Replay re-wraps Sandbox SDK text outputs into `{ text }` (`apps/web/src/lib/chat-messages.ts`), and `agent-usage.ts` counts both `tool-error` parts and `FAILED` Sandbox SDK `tool-result` payloads as tool errors.
- **R2 blob offloading & prompt images:** Assistant message `parts` up to 32 KiB stay inline in Convex; larger payloads spill to R2 (`messages.hydrateAssistantParts`, keyed by `assistantBlobKey`, verified by size/SHA-256 so outer-array validation suffices, with best-effort deletion of superseded blobs) (`packages/shared/src/assistant-blob.ts`, `packages/backend/convex/messages.ts`). Uploaded prompt images carry their R2 key in `filePart.providerMetadata.autopr.r2Key` for per-turn URL re-signing and are stripped before reaching model providers (`packages/shared/src/prompt-file-part.ts`). Thread cascade deletion preserves uploaded images because they are author-scoped and may be referenced by other threads (`packages/backend/convex/lib/cascadeDelete.ts`).

## Consequences

- Long-running multi-step turns remain resumable across web and mobile, resistant to context overflow, and safe under concurrent file edits and multi-thread sandbox sharing.
