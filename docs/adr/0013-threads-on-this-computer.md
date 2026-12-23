# ADR 0013: Threads on this computer

**Status:** Accepted. Extends ADR 0011, which put Autopr's own harness outside the VM.

## Decisions

- The desktop app offers two places for a thread: Boat and this computer. The web and mobile apps stay Boat-only, because a browser or a phone has no folder to work in. A thread never moves between places.
- Both places run the same harness (`packages/agent`) with the same prompts and tools. Only the session under the tools differs: Boat's SDK in the cloud, `packages/agent/src/local` here. Code that the Trigger.dev worker and the local process both need lives in `packages/runner`.
- The harness runs in its own process (`apps/local`), compiled into one file with Bun and shipped inside the desktop package, so users do not install Node. The app talks to it in JSON lines over standard input and output. There is no port, so other programs and web pages cannot reach it, and it ends with the app: when its input closes it stops every command it started and saves the turns.
- The local process answers the same calls as Convex and the web server for the parts the app uses. The app chooses by thread ID (`local_…`), so one set of screens serves both places.
- Local threads, messages and checkpoints stay in the app's data folder and never go to Convex. Local mode works without an account.
- Model keys for local threads are the user's own and sit in the system keychain. Keys saved on the web are not copied down, because ADR 0004 keeps them on the server.
- There is no operating system sandbox. Commands have the user's own rights, and the app says so. A thread asks before it changes a file or runs a command until the user picks a wider permission for that thread.
- A thread works in the chosen folder, or in a Git worktree of its own under `~/.autopr/worktrees`. Untracked files such as `.env` are not copied into a worktree.
- Commits use the user's own Git identity, and pull requests go through the user's own `gh` login, so local threads need no Autopr GitHub App.

## Rejected

- A local web server: any page in the browser could try to call it, so it would need its own authentication for no gain.
- Rewriting the harness in Rust: two harnesses drift, and the model loop spends its time waiting for the provider.
- Syncing local threads through Convex: it would send private code to a server that the user did not choose for that thread.
- Subagents, Pilots and Drive on this computer: they are built on Convex wakes and separate machines.
