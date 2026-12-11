# ADR 0013: Threads on the user's own machines (`autopr dock`)

**Status:** Accepted. Adds a second kind of machine next to the Boat sandboxes of ADR 0001.

## Decisions

- The dock follows Capy's Dock CLI (https://docs.capy.ai/dock): the user pairs a Linux, macOS or Windows machine once, leaves `autopr dock` running, and picks that machine when starting a thread or a Pilot. The agent loop stays in the Trigger.dev worker (ADR 0011); only its tool calls run on the device.
- Convex is the only transport, and it is the ledger. The worker writes a `deviceCalls` row, the dock claims it once, and output comes back as ordered chunk rows. The dock opens one outgoing connection and listens on no port, so it works behind any NAT or firewall and self-hosters configure nothing. The worker subscribes to the answer; web routes and Convex actions poll because they have no socket.
- Each call belongs to the current `devicePresence` row. Heartbeats keep that row through a temporary outage. Restarting the dock replaces it, and stopping or revoking the dock removes it. This invalidates all unfinished calls in one transaction, regardless of the backlog. Readers report them as lost until normal expiry clears them. Completed results remain readable.
- The inbox uses the presence ID to fetch up to eight open calls and only the running calls that need cancellation. Open calls can be almost 1 MiB each, so this leaves room under the 16 MiB transaction read limit. Each claim makes room for another call in the subscription.
- The worker retries a send with the same call ID. Convex accepts one claim per ID while the record exists and refuses expired calls. If a device disappears after claiming, the command may have run. The worker saves the turn and hands it to a new run without automatically replaying the command. A later model decision can still issue a new command.
- A device that is offline parks the run on a Trigger.dev waitpoint for up to 24 hours, which costs no compute. The device coming online completes it, and a one-minute cron tries again until Trigger.dev has accepted that, because a Convex action runs at most once.
- `sandboxId` is `dock:<deviceId>:<threadId>`, and `Sandboxes` picks the backend from that prefix, so tools, diffs and Git actions do not know which machine they talk to.
- Each thread gets a git worktree under `~/.autopr/worktrees`, from the linked clone whose `origin` matches the project, or from a clone the dock makes. The worktree has a detached base and its own branch, so the user's checkout is never touched.
- A device uses its own credentials. Autopr sends it no GitHub token and no project environment variables, changes nothing in the Git config that other branches share (only the tracking entry of the thread's own branch), and saves no setup snapshots, because the machine already has the user's setup and any process of that user could read what we send.
- The device proves itself with a random 256-bit token that Convex stores only as a hash. Approving a pairing needs the signed-in browser session on the web server, so a stolen access token alone cannot add a device, and the terminal confirms the account and name before it starts taking work. The first run needs an interactive terminal so a code never lands in a log.
- Revoking a device stops its token and fails its open calls. Its threads stay and can continue on the cloud.
- Moving a thread to the cloud starts from its pushed branch. Unpushed work stays in the worktree on the device, and the dialog says so, which is why a move does not delete the worktree. The dock also refuses to delete a worktree with uncommitted or unpushed work, so deleting a whole project can leave such folders behind. Deleting a project does not wait for a device that is offline either; its worktrees stay there. Removing a worktree also removes the thread's turn snapshots (`refs/autopr/turns/<thread>`) from the clone it came from. Files that Git ignores do not count as work, as in `git worktree remove`.
- The web app serves the installer and the CLI from its own origin with the Convex URL filled in, so a self-hosted Autopr installs a dock that talks to itself. The installer pins the SHA-256 of the CLI and of an official Node.js build, and on macOS and Windows also checks who signed Node. `verify` repeats the check on the installed files.
- The CLI is Effect end to end (`effect/cli`, `FileSystem`, `ChildProcessSpawner`, `SocketServer`, `Digest`, `SecureRandom`). What Effect has no API for, such as free disk space and the host name, is in one service, `apps/dock/src/host.ts`. Requests and answers are decoded with the schemas in `@autopr/shared/dock-protocol` on both ends. Commands run in Bash in their own process group, and in Git Bash on Windows, so the agent writes one shell dialect. They get the environment the dock was started in. A login shell per command would be slow and would mix what a profile prints into output that Autopr parses.

## Rejected

- A Cloudflare tunnel, as T3 Code uses for remote environments. Its agent runs on the host, so a dropped link there loses a view; ours runs in the cloud, so a link that drops mid-command leaves it unknown whether the command ran, and we would need the ledger anyway. A tunnel also needs a Cloudflare account, domain and API token from every self-hoster, and quick tunnels would put a shell-executing endpoint on a public URL.
- Running the agent loop on the device: closing a laptop lid would end the turn, and model keys would have to leave Vault (ADR 0004).
- Sending Boat-style GitHub tokens to the device: see the credentials decision above.

## Limits

- On Windows, file tools understand drive paths (`C:\src`, `/c/src`) and `/tmp`. Other Git Bash mounts, such as `/usr/bin`, work only in commands.
- On Windows, a process that a command leaves in the background after its shell exits keeps running when the dock stops, because Windows only finds it through the shell. Processes the agent starts as background processes are stopped everywhere.
- The device needs Git 2.31 or newer; `autopr dock doctor` checks it. Autopr's own Git calls there set the few output settings they parse (`diff.noprefix`, `color.ui`, `log.showSignature` and the like), so the owner's Git config cannot break the diff panel.
- Autopilot does not review a pull request whose thread is on a device, because a review runs on a copy of the machine and a device cannot be copied.
- A pull request from a fork is pushed to the fork's HTTPS address, so the device needs an HTTPS sign-in for GitHub (`gh auth login` sets one up) even when its clone uses SSH.
- The answer to one file listing or file check is limited to 1 MB; a larger one fails with a message that says so. File contents and command output are not limited this way, because they travel in chunks.
- Terminal, desktop preview and app previews. They need a byte stream rather than a call. If they are added, a direct link should carry the bytes while every call is still claimed in Convex.
