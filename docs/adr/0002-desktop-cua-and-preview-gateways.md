# ADR 0002: Desktop CUA, VNC Recovery, and Preview Gateways

**Status:** Accepted

## Context

Native sandboxes (Daytona and E2B) expose an Ubuntu desktop for Computer Use Agents (CUA), live noVNC viewing, demo recording, and `ttyd` terminals behind signed preview proxies. Desktop operations mutate a single shared X11 session, while multiple browser viewers may connect concurrently.

## Decisions

### 1. In-sandbox CUA gateway runtime (`infra/daytona/autopr/cua_gateway.py`)
- **Same-process SDK runtime:** The gateway uses an SDK-owned same-process runtime instead of a separate daemon socket and secondary readiness loop, avoiding a second runtime generation that can wedge while the desktop is live.
- **Pinned Driver 0.21 wheel:** Driver 0.21 ships generated types without root-package re-exports; keeping the wheel pinned makes the SDK contract deterministic.
- **Timeout alignment and lock release:** Native work ends before the 55-second `CUA_REQUEST_TIMEOUT_MS` HTTP attempt (fitting two idempotent attempts inside the 120-second `COMPUTER_ACTION_TIMEOUT_MS` action budget). On timeout, cancelling the submitted coroutine releases the serialization lock so a timed-out GUI action cannot continue executing behind the HTTP error.
- **Screenshot payload deduplication:** Because the SDK `image` and `image_data` fields contain the same PNG, the gateway returns only one copy to avoid doubling screenshot payloads over the preview proxy.

### 2. Serialized `ComputerSession` and CUA client compatibility
- All desktop actions run sequentially through `session.queue`, so mutable session fields (`lastObservation`, `observationRequest`, `trajectory`) require no separate locks. If an action exceeds its timeout, it fails immediately to the caller while holding the semaphore until its forked fibers settle so the next action never overlaps on X11 (`packages/agent/src/tools/computer.ts`).
- `parseCuaCommandResponse` accepts JSON bodies and falls back to the first `data:` SSE frame for wire compatibility with older gateway snapshots (`packages/agent/src/tools/cua-client.ts`).
- X11 pointer-mode setup is cached per `SandboxHandle` instance (WeakMap UUID) rather than by `sandboxId`, because a new handle represents a new connection lifecycle. Healthy native or labeled legacy gateways are still replaced proactively via the image launcher on implicit-session-capable images before actions or recording start.

### 3. Desktop health, VNC stream recovery, and multi-viewer fencing
- **Per-process health wins:** `desktopReady` returns `false` whenever any supervised process reports `running === false`, even if the provider's aggregate desktop status still lags as `active` (`packages/agent/src/sandbox/computer-use.ts`).
- **Non-disruptive startup & VNC ordering:** `ensureReadyNow` calls idempotent `api.start` so healthy VNC viewers are not dropped. During stream recovery (`recoverStreamNow`), a healthy `x11vnc` stays attached while only `noVNC` is replaced, waiting on a TCP probe to port 5901 (`x11vnc`) before starting `noVNC` and probing port 6080 because supervisor `running` flags can precede socket binding.
- **In-flight deduplication and serialization:** Backend desktop `opens` and `recoveries` use zero-TTL Effect `Cache`s so concurrent callers coalesce while in flight without caching signed URLs; recoveries await any in-flight open before running (`packages/backend/convex/lib/sandboxPreviews.ts`).
- **Client-side RFB discipline:** Viewers retry the signed websocket route locally (`MAX_LOCAL_CONNECTION_ATTEMPTS`) before escalating to shared proxy recovery so brief noVNC replacements at startup do not disconnect other viewers (`apps/web/src/components/thread/daytona-desktop-view.tsx`). Recovery requests are fenced by `failedRevision < currentConnection.revision` so stale failures from one viewport cannot tear down a route already recovered by another (`apps/web/src/components/thread/daytona-desktop-connection.ts`).

### 4. Signed preview gateways, terminals, and recordings
- **External proxy readiness:** Preview startup probes the provider's public preview proxy URL rather than relying on an in-sandbox listening socket because proxy routes converge asynchronously (`packages/backend/convex/lib/daytonaPreview.ts`).
- **Signed token path preservation:** `previewWebsocketUrl` appends service routes onto the existing `url.pathname` rather than root-resolving, preserving signed authorization tokens embedded in preview URL paths.
- **E2B preview gateway secret publication:** `infra/e2b/autopr/preview-gateway.mjs` writes its HMAC secret to a mode-0600 temp file and publishes it atomically with POSIX `linkSync` (ignoring `EEXIST`) rather than `renameSync`, ensuring first-writer-wins semantics across concurrent starts without invalidating signed URLs. `packages/agent/src/sandbox/e2b.ts` signs tokens with Web Crypto (`crypto.subtle`) instead of `node:crypto` so `apps/mobile` can transitively type-check through `packages/backend`.
- **Detached `ttyd` readiness marker:** Terminal readiness is determined from the `AUTOPR_TERMINAL_PORT=<port>` stdout sentinel printed after a loopback health check, because E2B can omit the parent shell's exit code for detached processes (`packages/backend/convex/lib/sandboxCommandOutput.ts`).
- **Recordings:** `DEMO_RECORDING_TYPE` stays `"daytona_recording"` across all desktop providers (including E2B) for backwards compatibility with stored threads (`packages/shared/src/agent-contract.ts`). Recording fetch errors scrub `HttpClientError` messages to `error.reason._tag` so signed URLs are never persisted to Convex (`packages/backend/convex/lib/recordingUploads.ts`).

## Consequences

- Desktop automation and VNC viewing remain resilient to concurrent viewers, slow proxy convergence, and mid-action timeouts without exposing signed preview tokens in logs or database errors.
