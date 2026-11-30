# ADR 0006: Sandbox Cost Tracking and Convex / Effect Runtimes

**Status:** Accepted

## Context

Autopr runs Effect services inside Convex's V8 isolate runtime, Convex's `"use node"` runtime, the TanStack Start web server, and Trigger.dev workers, while tracking the compute cost of every Boat sandbox.

## Decisions

### 1. Boat usage is the cost source
- **Authority:** Every thread machine (and every legacy project machine) gets a `sandboxCosts` row when it becomes ready. Its price is Boat's own billed total for that sandbox from `GET /sandboxes/{id}/usage` (`dollars`, size multiplier included), so there is no local metering or estimation (`packages/backend/convex/lib/sandboxCostSync.ts`). Forks for sub-agents and setup-snapshot builders get no row.
- **Sync:** A cron syncs active rows every five minutes (`sandboxCostActions.batchSyncActiveSandboxCosts`).
- **Deletion:** Boat answers 404 for a deleted sandbox's usage, so `deleteSandbox` reads the usage and records it before it deletes the sandbox, then marks the row pending and schedules a finalizing sync. A usage read that fails for any reason other than 404 aborts the delete, so the final total is never lost, and every write keeps the larger of the stored and reported cumulative totals (`packages/backend/convex/lib/projectSandbox.ts`). A row is finalized only once Boat answers 404; while Boat still reports the sandbox, the sync records its total and the row stays pending. A failed delete leaves the row active. A row whose sandbox vanished outside Autopr finalizes the same way. Failed finalizations retry with backoff for `FINALIZATION_WINDOW_MS`.

### 2. Convex and Effect runtime architecture
- **V8 vs Node action layers:** `DefaultActionLayer` (`packages/backend/convex/lib/runtime.ts`) stays strictly free of Node-only dependencies for Convex's default V8 runtime; `"use node"` actions use `NodeActionLayer` (`nodeRuntime.ts`).
- **Process-wide singletons & memoization:** `AgentLayer` (`packages/agent/src/layer.ts`) and `appMemoMap` (`apps/web/src/lib/runtime-layers.ts`) are built once per process so sandbox caches, credential clients, and `FileWriteLocks` are shared across all runtimes and turns. `ModelCredentialsLayer` stays request-free so web server and Trigger workers share it identically.
- **Lazy optional credentials:** `BoatApi` builds its client on first use and `WorkOSClient` reads optional env config at layer construction; both fail only when an action actually invokes them, so deployments and tests without every provider configured can still boot shared layers.
- **Failure-evicting memoization:** `cachedUntilFailure` caches successes with `Duration.infinity` and failures with `Duration.zero` while coalescing concurrent callers, preventing transient Vault/API errors from poisoning subsequent runs (`apps/web/src/lib/workos-vault-store.ts`).
- **Keyed cache identity & schema helpers:** `Keyed<P>` hashes and compares solely on `key` so concurrent Effect Cache lookups share the first caller's payload (`packages/agent/src/internal/keyed.ts`). `TrimmedText` applies length bounds on both encoded and decoded sides so LLM JSON Schemas advertise constraints while still validating post-trim (`packages/agent/src/internal/schema.ts`).

### 3. Project and thread settings defaults
- **Copy-on-create project agent settings:** Changing project defaults affects only new threads, keeping in-progress threads stable (`packages/backend/convex/projects.ts`).
- **Graceful Labs & legacy thread compatibility:** Disabling the Labs demo-recording experiment makes `projectDemoDefault` return `false` without blocking new threads (`packages/backend/convex/lib/userSettings.ts`). Importing a PR thread skips demo recording rather than failing when Labs access is off (`packages/backend/convex/threads.ts`). The stored `computerUseEnabled` setting is ignored: computer use is per turn, granted only when the latest user message asks for it or the thread records a demo (`packages/agent/src/computer-use-policy.ts`).

## Consequences

- Shared Effect layers boot cleanly across V8, Node, web, and worker environments without unnecessary credential coupling, and cost metering avoids double-counting across retries and pauses.
