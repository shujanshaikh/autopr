# ADR 0001: Boat Sandboxes, Isolation, and Lifecycle

**Status:** Accepted

## Decisions

- Autopr runs on Boat alone, because one provider's semantics (desktop, Chrome, hosted ports, a persistent disk, forks, saved snapshots) beat a lowest-common-denominator driver. Daytona, E2B, Freestyle, and Instabox were removed.
- Autopr does not use `@boatdev/sdk`: it is a generated REST client and adds nothing over the Sandbox SDK's `api.request`.
- `attachableBoat` (`packages/agent/src/sandbox/boat.ts`) attaches with a plain `GET /sandboxes/{id}`, because the Sandbox SDK only attaches to sandboxes whose name carries its own metadata, and Autopr creates, forks, and boots sandboxes through Boat's API.
- Sandboxes are created and forked with `noEnv: true`, `visibility: "private"`, and `monitoring: false`. A Boat environment passes the account's GitHub, agent, and Boat credentials into the VM; an organization's default visibility can be shared; and the Sandbox SDK moves file contents and secrets through command output, which monitoring would keep.
- Environment variables have two scopes, project and thread, and no personal scope, because a project belongs to one person.
- Command output is not masked. A command that prints a value puts it in the transcript, and that is an accepted risk.
- Names read back from the VM are filtered to valid shell identifiers, because the agent can write `env.json`.
- A running dev server keeps its old environment until it restarts.
- A thread machine's environment revision is the project revision plus the thread revision. Both only grow, so the sum changes whenever either changes.
- A failed environment copy fails the turn or the terminal, so a removed variable never reaches the next turn or shell.
- Stopped machines are never woken for an environment update.
- Setup scripts read secrets from the environment and never write them to disk, because files the setup script writes land in the saved snapshot.
- Boat's `ttlSeconds` does not count commands as activity, so Autopr renews it while long work runs.
- Boat's resume is warm (verified live): processes survive a stop and resume.
- The setup marker lives in Git's directory (`autopr-setup.done`), so it never shows in `git status`.
- Convex runs no Git. The web route holds the GitHub token and prepares the checkout.
- Saved snapshots need a paid Boat plan. On the trial the save fails and threads boot from Boat's stock image.
- Passive reads (status, Git inspection) never wake a stopped VM (`packages/agent/src/sandbox/sandboxes.test.ts`).
- Each user's sandboxes run on the deployment's Boat account (`BOAT_API_KEY`) or on their own, connected with OAuth. When Boat revokes a connection, runs fail with "Connect Boat again" instead of silently moving to the deployment's account.
- Switching back to the deployment's account only moves new sandboxes and keeps the connection, so sandboxes on the user's account stay reachable. Only Disconnect drops it.
- With both accounts available, a sandbox or saved snapshot is looked up on one and, after a not-found, on the other. A sandbox counts as gone only when both say so, so idle cleanup never mistakes a machine on the other account for a deleted one.
- Boat tokens live in Convex, not Vault, because Convex actions and crons call Boat themselves.
- Boat ends a connection when two refreshes overlap or an old refresh token is replayed after a minute, so a refresh holds a lease in Convex. A failed refresh is repeated once with the same token and keeps its lease until it expires.
- Rotation kills the old access token at once, so near expiry every Boat call first asks Convex for the current one.
- An authorization code is claimed before it is exchanged, because a reloaded callback would exchange it twice and Boat may revoke what a reused code issued.
- An agent run reads its Boat token with the thread's newest persistence grant, because a connection cached by the previous turn can outlive that turn's grant. Work an agent run hands to `ServerRuntime` must carry `BoatCredentials` along, or it falls back to the deployment's account.
