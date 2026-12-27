# ADR 0004: Secrets, Vault and sessions

**Status:** Accepted. Turns run on the user's Anthropic or OpenAI API key ([ADR 0011](0011-own-harness-outside-the-vm.md)).

## Decisions

- Secrets and raw tokens never go in a Trigger.dev payload, because Trigger.dev retains payloads. The worker reads keys from WorkOS Vault.
- Raw provider tokens stay on the server and out of browsers and logs.
- Vault records are untrusted: an undecodable record reads as absent, and `take()` consumes a record at most once, failing closed (`apps/web/src/lib/workos-vault-store.ts`).
- Proxied requests always send `x-autopr-workos-access-token`, even when empty, so AuthKit falls back to its cookie (`apps/web/src/lib/workos-access-token.ts`).
- `AuthKitProvider` sets `onSessionExpired={false}`, so a WorkOS outage never reloads the page (`apps/web/src/providers.tsx`).
- App pages carry the signed-in user in their HTML, so each one opts in through `signedInPage`, which also sends `private, no-store`. The access token never goes in the HTML, and `/` never opts in, because it must stay cacheable (`apps/web/src/lib/signed-in-page.ts`).
- `AuthGate` draws the page for a user the server has signed in, before Convex confirms them. Pages ask `useSignedIn`, not `useConvexAuth`, before a query. Those queries wait for the token and travel with it. Convex forgets to wait when the connection drops and returns, so `SignedInSocket` reports a socket as open only once the token request is answered (`apps/web/src/lib/signed-in-socket.ts`). Work that cannot be cancelled, such as warming other tabs, still waits for `useConvexAuth` (`apps/web/src/lib/signed-in.ts`).
- When WorkOS answers that there is no token, the page is taken down before Convex hears about it, because signed-out queries return empty lists, not errors. A failed token request is retried, because it says nothing about the session (`apps/web/src/providers.tsx`).
