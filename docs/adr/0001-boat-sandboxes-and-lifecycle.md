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
