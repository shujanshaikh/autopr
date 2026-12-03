# ADR 0006: Sandbox Cost Tracking and Convex / Effect Runtimes

**Status:** Accepted

## Decisions

- Boat's billed dollars are the cost authority. Autopr does no local metering.
- Boat answers 404 for a deleted sandbox's usage, so `deleteSandbox` reads usage before it deletes (`packages/backend/convex/lib/projectSandbox.ts`).
- Forks and setup-snapshot builders get no cost row.
- Credential layers (`BoatApi`, `WorkOSClient`) build lazily, so the app boots without every provider configured.
- `cachedUntilFailure` evicts cached failures, so a transient Vault error does not poison later runs (`apps/web/src/lib/workos-vault-store.ts`).
- `TrimmedText` bounds both encoded and decoded sides, so JSON Schema advertises the constraint (`packages/agent/src/internal/schema.ts`).
