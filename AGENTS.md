# Autopr

Autopr is an open-source, bring-your-own-key cloud coding agent platform with web and mobile clients. Autopr's own model loop runs each turn in a Trigger.dev worker and calls its tools in that thread's own Boat VM; Convex holds the live read model.

Work is done when `pnpm check` (lint, types, comment ban, import boundaries) and `pnpm test` pass.

## Pull requests

- Open a pull request only when the developer asks for one.
- Title: a conventional commit in plain language, e.g. `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then the fix. End with the model and harness that did the work.
- UI changes carry before/after images; motion or timing carries a short video. Upload them to GitHub.
- One concern per pull request. If the description says "also", split it.
- Plans, research notes, and agent scratch stay outside the worktree; the merged pull request is the record.

## Vendored repositories

`pnpm install` clones read-only copies of libraries this project uses into `repos/` (gitignored), pinned to the installed version. Application code still imports from the installed packages.

- Before writing Effect code, read `repos/effect/LLMS.md`, then check `repos/effect/` for idiomatic usage, tests, and API design. Treat it as the source of truth over memory or web search.
- Do not edit or import anything under `repos/` unless asked.
- If `repos/effect` is missing or stale, run `pnpm vendor-repos`.
