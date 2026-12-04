# ADR 0004: Secrets, Vault and sessions

**Status:** Accepted. Turns run on the user's Anthropic or OpenAI API key ([ADR 0011](0011-harness-turns-on-boat.md)).

## Decisions

- Secrets and raw tokens never go in a Trigger.dev payload, because Trigger.dev retains payloads. Only the model proxy reads a user's API keys from WorkOS Vault, once per request ([ADR 0011](0011-harness-turns-on-boat.md)).
- Raw provider tokens stay on the server and out of browsers and logs.
- Vault records are untrusted: an undecodable record reads as absent, and `take()` consumes a record at most once, failing closed (`apps/web/src/lib/workos-vault-store.ts`).
- Proxied requests always send `x-autopr-workos-access-token`, even when empty, so AuthKit falls back to its cookie (`apps/web/src/lib/workos-access-token.ts`).
- `AuthKitProvider` sets `onSessionExpired={false}`, so a WorkOS outage never reloads the page (`apps/web/src/providers.tsx`).
