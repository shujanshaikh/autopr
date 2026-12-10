# ADR 0006: Convex / Effect Runtimes

**Status:** Accepted

## Decisions

- Credential layers (`BoatApi`, `WorkOSClient`) build lazily, so the app boots without every provider configured.
- `cachedUntilFailure` evicts cached failures, so a transient Vault error does not poison later runs (`apps/web/src/lib/workos-vault-store.ts`).
- `TrimmedText` bounds both encoded and decoded sides, so JSON Schema advertises the constraint (`packages/agent/src/internal/schema.ts`).
