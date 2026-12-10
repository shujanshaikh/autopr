# Autopr

Autopr is an open-source, bring-your-own-key cloud coding agent platform with web and mobile clients. Autopr's own model loop runs each turn in a Trigger.dev worker and calls its tools in that thread's own Boat VM; Convex holds the live read model.

Work is done when `pnpm check` and `pnpm test` pass.

Before writing Effect code, read `repos/effect/LLMS.md`, then check `repos/effect/` for idiomatic usage, tests, and API design. Treat it as the source of truth over memory or web search.

## Pull requests

- Open a pull request only when the developer asks for one.
- Body: the problem in a sentence or two, then the fix.
- UI changes carry before/after images; motion or timing carries a short video. Upload them to GitHub.
- One concern per pull request. If the description says "also", split it.
