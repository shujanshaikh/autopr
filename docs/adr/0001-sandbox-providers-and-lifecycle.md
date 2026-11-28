# ADR 0001: Sandbox Providers, Isolation, and Lifecycle

**Status:** Accepted

## Context

Autopr runs coding agents across multiple sandbox providers with different APIs, filesystem layouts, sleep/resume semantics, and feature sets. Passive reads (status polling, Git inspection) must not wake stopped VMs or skew billing, and environment variable updates must remain atomic across concurrent callers.

## Decisions

### 1. Two-tier sandbox provider integration model
- **Native providers** (`daytona`, `e2b`) support full desktop/CUA, signed previews, demo recordings, cost tracking, and project environment variables (`packages/config/sandbox-providers.ts`).
- **Generic Sandbox SDK providers** (`boat`, `freestyle`, `instabox`) integrate via `@opencoredev/sandbox-sdk` using `<NAME>_API_KEY` for commands, files, and Git only. Web and mobile hide desktop, terminal preview, and project env-var surfaces for non-native providers (`apps/web/src/components/thread/thread-diff-panel.tsx`, `apps/mobile/src/screens/ThreadScreen.tsx`), and backend terminal preview actions validate `requireNativeProvider` before resolving worktrees so paused sandboxes are never woken only to reject the request (`packages/backend/convex/projectActions.ts`).
- **Backwards-compatible Daytona fallback:** `resolvedSandboxProvider(undefined)` always resolves to `"daytona"` so projects persisted before multi-provider selection continue to bind to Daytona.

### 2. Passive reads via `NativeShell` instead of Sandbox SDK attach
- Passive reads (Git status, workspace inspection) run through the provider's native API (`NativeShell` in `packages/agent/src/sandbox/handle.ts`, `inspectedShell` in `apps/web/src/lib/sandbox-git-server.ts`) rather than attaching Sandbox SDK, because attaching starts stopped sandboxes and renews E2B's idle timer.
- **E2B idle timer discipline:** `E2BSandboxes.inspect` connects with `timeoutMs: 0` so polling never keeps an idle VM alive (`packages/agent/src/sandbox/e2b.ts`). Conversely, `e2bAttach` immediately calls `desktop.refreshActivity` after attaching Sandbox SDK because the SDK connection alters E2B's timeout window.
- **Freestyle passive state:** `SdkProviders.freestyleVmState` queries `GET /v5/vms/{vmId}` directly because connecting through Sandbox SDK reads a file inside the VM and wakes paused VMs (`packages/agent/src/sandbox/sdk-runtime.ts`).

### 3. Provider-specific workspace roots and shell execution
- **Instabox:** `INSTABOX_SANDBOX_WORKDIR` is `/data/workspace` instead of `/workspace` because Instabox symlinks `/workspace` to persistent disk; Git records worktree realpaths and Sandbox SDK file tools reject symlinked paths (`packages/agent/src/sandbox/repo-path.ts`).
- **Boat:** `BOAT_SANDBOX_WORKDIR` is `/home/user` because Boat snapshots `/home/user` on stop while `/workspace` may not survive stop/resume.
- **Login Bash & output budgets:** Sandbox SDK defaults to `sh`, so `bashCommand` wraps commands in `bash -lc` (optionally with `runuser -u <user> --`) (`packages/agent/src/sandbox/shell.ts`). Native attachment wraps `exec` and `startProcess` identically (as user `e2b` with the current secret manifest on E2B) while keeping sandbox lifecycle ownership in Autopr (`packages/agent/src/sandbox/sdk-attach.ts`, `packages/agent/src/sandbox/e2b.ts`). `runSandboxCommand` sets `maxOutputBytes` to 16 MiB because file reads and Git diffs enforce their own budgets at the source (`packages/agent/src/sandbox/execute.ts`).
- **Single stdout alias selection:** `daytonaShell` reads `response.result || response.artifacts?.stdout || ""`, and `sandboxCommandStdout` picks `stdout` before falling back to interleaved `output`—never concatenating both—because concatenating duplicate aliases corrupts machine-readable Git output such as branch names and SHAs (`packages/agent/src/sandbox/daytona.ts`, `packages/backend/convex/lib/sandboxCommandOutput.ts`).

### 4. Boat direct API lifecycle and metadata limits
- Boat sandboxes are created with `boat({ snapshots: true })` so stopping preserves disk state (`packages/agent/src/sandbox/sdk-runtime.ts`).
- Because Sandbox SDK lacks pause for Boat and collapses non-running states to `stopped`, Autopr drives Boat stop/resume directly against Boat's raw HTTP API: waiting for `archiving` before `/resume`, waiting for startup states before `/stop`, and invoking `stopSdkSandbox` whenever normalized status is not `deleted`.
- Boat packs labels into a 120-character name field, so sandbox names are not stored as labels on SDK sandboxes; only the project label (`AUTOPR_PROJECT_LABEL`) is verified during binding (`packages/agent/src/sandbox/sdk-runtime.ts`, `packages/backend/convex/projectActions.ts`).

### 5. Daytona network policy and sandbox binding boundaries
- Daytona treats an empty `domainAllowList` as unset (unrestricted outbound internet). Because Daytona only accepts `updateNetworkSettings` on started sandboxes, stopped sandboxes with a mismatched policy are refused when a restricted allow-list is configured, but allowed to start with their stricter existing policy when relaxing to unrestricted (`packages/agent/src/sandbox/daytona.ts`).
- During sandbox binding, every failure before `markSandboxReadyInternal` is wrapped in `ConvexError` (`SANDBOX_BIND_FAILED`) so callers can distinguish a definitively rejected candidate (safe to delete) from a lost network response, and `sandboxWorkDir` is always recomputed fresh for the target provider (`packages/backend/convex/projectActions.ts`).

### 6. Project environment variable storage and distributed E2B locking
- Daytona stores env vars directly via `updateEnv` (migrating away from legacy write-only Daytona secrets on re-import, and rolling back secrets on stopped sandboxes without starting them). E2B stores each value in E2B's secret store and writes an in-sandbox manifest file (`packages/backend/convex/lib/sandboxEnvironmentUpdates.ts`).
- Concurrent E2B env updates are serialized behind a Convex project lock with a 10-minute lease TTL. Release failures are logged and swallowed (covered by lease expiry). The lock is renewed after sandbox resume and immediately before writing the manifest; an expired owner may renew until a newer acquisition atomically replaces its `operationId`, making rollback safe without a background heartbeat (`packages/backend/convex/projects.ts`).
- E2B imports use `Effect.partition` so every secret creation settles before rollback destroys newly created secrets, and failed deletes re-upsert the Convex `sandboxSecrets` reference so cleanup stays retryable.

### 7. Repository setup runs once per workspace, recorded in Git's directory
- A repository may commit `.autopr/setup.sh`. `makeAgentRun` runs it before the agent's first step in each workspace and tells the agent the outcome in the setup context (`packages/agent/src/workspace-setup.ts`).
- The completion marker is the script's Git blob hash in `$(git rev-parse --absolute-git-dir)/autopr-setup.done`. Each linked worktree has its own Git directory, so a new thread worktree runs setup while later turns in the same workspace skip it; `git worktree remove` deletes the marker with the worktree. The marker never appears in `git status`.
- Concurrent turns serialize on `flock` when the image provides it. Failures are not recorded, so the next turn retries; setup is capped by `timeout` at 15 minutes (then killed 30 seconds later) so a hung script cannot occupy every turn. The setup process does not inherit the lock, so background processes it leaves running do not block later turns.
- There is no provider-level snapshot of the post-setup sandbox. Each project owns one long-lived sandbox whose disk persists across turns, so the post-setup state and package caches already persist; nothing would ever boot a second sandbox from such a snapshot.

### 8. Idle sandboxes sleep after two minutes and keep their disk
- `SANDBOX_IDLE_MINUTES` is 2 for every provider (`packages/agent/src/sandbox/repo-path.ts`). Daytona sets `autoStopInterval` on create and re-applies it, like `autoArchiveInterval`, every time Autopr starts an existing sandbox. E2B passes it as the connect/create timeout with `onTimeout: pause` and `autoResume`. Freestyle receives `idleTimeoutMs` on create only, so sandboxes created earlier keep their old window; Instabox gets its five-minute minimum. Boat has no idle timer. Sleep is always stop or pause, never delete, so the disk survives.
- Provider idle timers do not see an agent thinking between tool calls and may not count a long-running command, so a turn keeps its own sandbox awake: `makeAgentRun` forks a heartbeat into the turn's scope that calls `SandboxHandle.keepAlive` every 30 seconds, each ping capped at 10 seconds so a stalled request cannot use up the window, until the scope closes (Daytona `refreshActivity`, E2B `setTimeout`, Sandbox SDK providers a no-op command). The task path closes the scope when the stream ends; the session path closes it in `onTurnComplete`, when turn setup fails, or when the run is cancelled (`apps/web/src/trigger/agent-chat.ts`). A failed ping is logged, not fatal.
- An open desktop or terminal viewer refreshes activity every minute (`DESKTOP_PREVIEW_HEARTBEAT_MS`), inside the two-minute window.
- The persisted `sandboxRuntimeStatus` follows the fast sleep: the turn worker marks it `started` right after it opens the sandbox and before workspace setup (`makeAgentRun`'s `onSandboxReady` calls `threads.markSandboxAwakeFromAgent`), not when Trigger.dev accepts the run, and a Git read probes the sandbox without waking it and, when it is asleep, refreshes the status from the provider so the thread stops reading a stopped VM.

## Consequences

- Provider quirks remain isolated at the adapter boundary in `packages/agent/src/sandbox/` and `packages/backend/convex/lib/`.
- Adding a new Sandbox SDK provider requires only config registration unless native desktop, preview, or billing support is needed.
