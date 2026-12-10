# ADR 0006: Convex / Effect Runtimes

**Status:** Accepted

## Decisions

- Credential layers (`BoatApi`, `WorkOSClient`) build lazily, so the app boots without every provider configured.
- `TrimmedText` bounds both encoded and decoded sides, so JSON Schema advertises the constraint (`packages/agent/src/internal/schema.ts`).
