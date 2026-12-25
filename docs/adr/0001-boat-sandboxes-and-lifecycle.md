# ADR 0001: Boat Sandboxes, Isolation, and Lifecycle

**Status:** Accepted

## Decisions

- Autopr runs on Boat alone, because one provider's semantics (desktop, Chrome, hosted ports, a persistent disk, forks, saved snapshots) beat a lowest-common-denominator driver. Daytona, E2B, Freestyle, and Instabox were removed.
- Autopr does not use `@boatdev/sdk`: it is a generated REST client and adds nothing over the Sandbox SDK's `api.request`.
- `attachableBoat` (`packages/agent/src/sandbox/boat.ts`) attaches with the machine record the caller has just got from Boat, and asks Boat nothing itself. The Sandbox SDK only attaches to sandboxes whose name carries its own metadata, and Autopr creates, forks, and boots sandboxes through Boat's API.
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
- Connecting to a machine renews its `ttlSeconds` first and uses the state in that answer, because a running machine then needs one request. It reads the machine only when the renewal failed, reported no state, or found the machine still stopping, because Boat does not document what a renewal answers for a stopped or stopping machine.
- Boat's resume is warm (verified live): processes survive a stop and resume.
- The setup marker lives in Git's directory (`autopr-setup.done`), so it never shows in `git status`.
- Convex runs no Git. The web route holds the GitHub token and prepares the checkout.
- Saved snapshots need a paid Boat plan. On the trial, and on plans that do not include them, Boat refuses the save and threads boot from Boat's stock image. A refused save ends the setup snapshot task as finished, because Trigger.dev clears a failed run's idempotency key and every new thread would build another machine.
- Passive reads (status, Git inspection) never wake a stopped VM (`packages/agent/src/sandbox/sandboxes.test.ts`).
- Each user's sandboxes run on their own Boat account, connected with OAuth. The deployment has no Boat account, so a user who has not connected one, or whose connection Boat revoked, gets "Connect your Boat account" instead of a sandbox. Autopr does not track what sandboxes cost; Boat bills the user.
- Boat tokens live in Convex, not Vault, because Convex actions and crons call Boat themselves.
- Boat ends a connection when two refreshes overlap or an old refresh token is replayed after a minute, so a refresh holds a lease in Convex. A failed refresh is repeated once with the same token and keeps its lease until it expires.
- Rotation kills the old access token at once, so near expiry every Boat call first asks Convex for the current one.
- An authorization code is claimed before it is exchanged, because a reloaded callback would exchange it twice and Boat may revoke what a reused code issued.
- An agent run reads its Boat token with the thread's newest persistence grant, because a connection cached by the previous turn can outlive that turn's grant. Work an agent run hands to `ServerRuntime` must carry `BoatCredentials` along, or it falls back to the deployment's account.
- A merged pull request deletes its thread's sandbox at once, but a merge can leave uncommitted or unpushed work behind, so the sandbox is woken to check and kept if it has any. The idle limit later deletes it without checking.
- After a merge the unpushed check also covers other local branches and stashes, and a checkout that is not ready is kept, because nobody asked for this deletion. It excludes the pull request's merged head, because after a squash merge and `git fetch --prune` no remote branch contains those commits.
- A message sent after the merge means the thread is still in use, so its sandbox is left to the idle limit.
- A merge is only seen through the GitHub webhook. Without one, the idle limit is the only cleanup.
