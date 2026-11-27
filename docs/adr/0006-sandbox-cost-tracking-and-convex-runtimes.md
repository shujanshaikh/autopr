# ADR 0006: Sandbox Cost Tracking and Convex / Effect Runtimes

**Status:** Accepted

## Context

Autopr runs Effect services inside Convex's V8 isolate runtime, Convex's `"use node"` runtime, the TanStack Start web server, and Trigger.dev workers, while tracking sandbox compute costs across providers with different billing APIs.

## Decisions

### 1. Provider-scoped sandbox cost tracking
- **Coverage and authority:** Cost rows are recorded only for Daytona (`authoritative`, from Daytona's analytics API) and E2B (`estimated`, from E2B's lifecycle events API). Other providers create no `sandboxCosts` rows (`packages/backend/convex/sandboxCosts.ts`).
- **E2B estimation model:** Costs apply public per-second vCPU and GiB-RAM rates to allocated resources over active execution runtime (not CPU utilization), explicitly excluding plan fees, credits, taxes, and negotiated pricing (`packages/backend/convex/lib/e2bPricing.ts`).
- **Bespoke E2B lifecycle client & event compatibility:** `E2BLifecycleEvents` queries E2B's lifecycle events API directly via `HttpClient` because it is separate from the E2B sandbox SDK OpenAPI spec (`packages/backend/convex/lib/e2bUsage.ts`). Executions merge idempotently by provider `executionId` so retries and pause-then-kill sequences never double-count runtime, preferring v2 terminal event measurements (`event.execution`) and falling back to v1 start/stop timestamp matching.
- **Retention, ordering, and finalization invariants:**
  - Usage sync fetches lifecycle event history *before* live sandbox `info` so recent pauses/resumes are reflected in the metering snapshot (`packages/backend/convex/lib/sandboxCostSync.ts`).
  - History completeness tracks E2B's default 7-day event retention window.
  - After a 404 without a `killed` event, finalization waits `FINALIZATION_WINDOW_MS` so asynchronous terminal events (including external deletion) can arrive.
  - `requestE2BUsageSyncInternal` never adds locally elapsed wall-clock time; it schedules a provider sync and advances `lastSyncedAt` as a monotonic watermark to reject stale pre-transition snapshots (`packages/backend/convex/sandboxCosts.ts`).
  - Convex actions schedule immediate E2B usage refreshes on pause/resume, while external agent turns and git routes rely on the periodic cost-sync cron (`packages/backend/convex/lib/projectSandbox.ts`).

### 2. Convex and Effect runtime architecture
- **V8 vs Node action layers:** `DefaultActionLayer` (`packages/backend/convex/lib/runtime.ts`) stays strictly free of Node-only dependencies for Convex's default V8 runtime; `"use node"` actions use `NodeActionLayer` (`nodeRuntime.ts`).
- **Process-wide singletons & memoization:** `AgentLayer` (`packages/agent/src/layer.ts`) and `appMemoMap` (`apps/web/src/lib/runtime-layers.ts`) are built once per process so sandbox caches, CUA recovery state, credential clients, and `FileWriteLocks` are shared across all runtimes and turns. `ModelCredentialsLayer` stays request-free so web server and Trigger workers share it identically.
- **Lazy optional provider credentials:** `DaytonaClient`, `E2BLifecycleEvents`, `DaytonaAnalytics`, and `WorkOSClient` read optional env config at layer construction and fail only when an action actually invokes them, so deployments and tests without every provider configured can still boot shared layers.
- **Failure-evicting memoization:** `cachedUntilFailure` caches successes with `Duration.infinity` and failures with `Duration.zero` while coalescing concurrent callers, preventing transient Vault/API errors from poisoning subsequent runs (`apps/web/src/lib/workos-vault-store.ts`).
- **Keyed cache identity & schema helpers:** `Keyed<P>` hashes and compares solely on `key` so concurrent Effect Cache lookups share the first caller's payload (`packages/agent/src/internal/keyed.ts`). `TrimmedText` applies length bounds on both encoded and decoded sides so LLM JSON Schemas advertise constraints while still validating post-trim (`packages/agent/src/internal/schema.ts`).

### 3. Project and thread settings defaults
- **Copy-on-create project agent settings:** Changing project defaults affects only new threads, keeping in-progress threads stable (`packages/backend/convex/projects.ts`).
- **Graceful Labs & legacy thread compatibility:** Disabling the Labs demo-recording experiment makes `projectDemoDefault` return `false` without blocking new threads; legacy threads with `computerUseEnabled === undefined` retain computer use (`packages/backend/convex/lib/userSettings.ts`). Importing a PR thread skips demo recording rather than failing when computer use is disabled (`packages/backend/convex/threads.ts`).

## Consequences

- Shared Effect layers boot cleanly across V8, Node, web, and worker environments without unnecessary credential coupling, and cost metering avoids double-counting across retries and pauses.
