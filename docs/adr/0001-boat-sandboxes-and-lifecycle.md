# ADR 0001: Boat Sandboxes, Isolation, and Lifecycle

**Status:** Accepted

## Context

Every Autopr project and thread runs in a [Boat](https://boat.dev) sandbox: an Ubuntu VM with a desktop, Chrome, hosted ports, a disk that survives stop and resume, background snapshots, forks, and saved snapshots. Autopr once supported Daytona, E2B, Freestyle, and Instabox as well; they were removed so one provider's semantics can be used directly instead of through a lowest-common-denominator driver. Passive reads (status polling, Git inspection) must not wake stopped VMs, and the agent must never see the operator's own credentials.

## Decisions

### 1. Boat's HTTP API for lifecycle, Sandbox SDK for the agent
- Lifecycle runs against Boat's REST API through `BoatApi` (`packages/agent/src/sandbox/boat.ts`): create, resume, stop, fork, delete, saved snapshots, desktop URLs, hosted ports, and usage. Requests go through Sandbox SDK's `boat().api`, which carries the key, retries, and redaction.
- The agent's tools (`run`, file tools, background processes) come from `@opencoredev/sandbox-sdk` on top of the same Boat sandbox. `attachableBoat` replaces the SDK provider's `connect` with a plain `GET /sandboxes/{id}`, because the SDK otherwise only attaches to sandboxes whose name carries its own encoded metadata, and Autopr creates, forks, and boots sandboxes from snapshots through Boat's API.
- The official `@boatdev/sdk` is not used: it is a generated REST client and adds nothing the SDK's `api.request` lacks.

### 2. No account credentials in a sandbox
- Sandboxes are created and forked with `noEnv: true`. A Boat environment, including the default one, passes the account's GitHub, agent, and Boat credentials into the VM, and an API key cannot turn those flags off. Repository code and the agent run in the VM, so they must not see them. They are also created and forked with `visibility: "private"`, so an organization whose new sandboxes default to shared does not open Autopr's VMs to every member. They are created with `monitoring: false` (forks inherit it), so Boat keeps no command history or process output: the Sandbox SDK moves file contents, including the environment file, through command output, and the agent's commands can print secrets.

### 3. Project environment variables live in the VM
- Values are written to `/home/user/.autopr/env.json` (source) and `/home/user/.autopr/env` (shell `export` lines, mode 0600), staged under a random name and renamed into place so a command never sources a half-written file (`packages/agent/src/sandbox/environment.ts`, `packages/backend/convex/lib/sandboxEnvironmentUpdates.ts`). Convex stores only the names. Names read back from the VM are filtered to `[A-Za-z_][A-Za-z0-9_]*`, because the agent can write `env.json`.
- Every agent command and background process runs through `bashCommand`, which sources the file first; the terminal's login shell does the same. A running dev server keeps its old environment until restarted.
- Updates read the project machine's file, merge, and write under the Convex project lock (`acquire/renew/releaseSandboxEnvironmentUpdateInternal`) so concurrent imports cannot lose each other's values. An update touches only the project machine, and it writes the file before it changes the project's variables. The `env` script's first line carries the version its values belong to (`AUTOPR_ENV_VERSION`, the project's variable names and update times, read before the copy). Both provisioning, which runs before every turn, and opening a thread terminal read that line on the thread machine and copy the project machine's values when it differs from the project's version. Values and version are one file, so concurrent copies leave a consistent pair, and a copy that raced an update carries an older version and runs again next time. A failed copy fails the turn or the terminal rather than running with stale values, so a removed variable never reaches the next turn or shell. Stopped thread machines are never woken for an update. The setup-snapshot builder gets the values for setup and clears them before the snapshot is saved, so snapshots never carry secrets.

### 4. Idle sandboxes stop after two minutes and keep their disk
- Boat's `ttlSeconds` is an auto-stop deadline counted from create, resume, fork, or `PATCH`. Autopr sets it to `SANDBOX_IDLE_MINUTES` (2) everywhere, and both `SandboxHandle.keepAlive` and starting an already-running sandbox re-`PATCH` it, so it behaves as an idle timer. Boat does not count commands as activity, so anything that can outlast the window (project creation's clone, the setup-snapshot builder, a turn) runs under `keepSandboxAwake`. A turn pings every 30 seconds through `keepSandboxAwake` (`makeAgentRun`), and an open desktop or terminal viewer pings every minute (`DESKTOP_PREVIEW_HEARTBEAT_MS`).
- Stop is `POST /stop` and waits for `archived` (Boat snapshots the disk); start is `POST /resume` with the idle `ttlSeconds` and waits for `ready`/`idle`/`running`. Starting a sandbox that is still `archiving` waits for the stop to finish first; stopping one that is still starting waits for it to run. `/home/user` survives; processes do not.
- The persisted `sandboxRuntimeStatus` follows the fast sleep: the turn worker marks it `started` once it opens the sandbox, and a Git read probes without waking the VM (`Sandboxes.inspect` refuses a stopped sandbox) and refreshes the status from Boat.

### 5. Workspace root and shell
- The repository lives under `/home/user`, which Boat keeps across stop, resume, fork, and snapshots (`packages/agent/src/sandbox/repo-path.ts`).
- Sandbox SDK runs `sh`, so `bashProvider` wraps every command and background process in `bash -lc` after sourcing the environment file (`packages/agent/src/sandbox/sdk-attach.ts`, `shell.ts`). `runSandboxCommand` sets `maxOutputBytes` to 16 MiB because file reads and Git diffs enforce their own budgets.
- `sandboxCommandStdout` picks `stdout` before the interleaved `output`, never both, because concatenating them corrupts machine-readable Git output.

### 6. Repository setup runs once per workspace, recorded in Git's directory
- A repository may commit `.autopr/setup.sh`. `makeAgentRun` runs it before the agent's first step in each workspace and tells the agent the outcome (`packages/agent/src/workspace-setup.ts`).
- The completion marker is the script's Git blob hash in `$(git rev-parse --absolute-git-dir)/autopr-setup.done`, so later turns in the checkout skip setup until the script changes, and the marker never appears in `git status`. Concurrent turns serialize on `flock`; failures are not recorded so the next turn retries; setup is capped at 15 minutes.

### 7. A thread that does not share the project machine gets its own machine
- **Two modes.** A thread either shares the project machine (`workspaceMode: "checkout"`) or owns a machine (`workspaceMode: "worktree"`, `threadOwnsMachine`). Pull-request imports own a machine too.
- **Provisioning.** `projectActions.provisionThreadMachine` (`ThreadWorkspaces.provision`) reuses the machine a failed attempt left, or creates one from the project's saved setup snapshot when there is one, else from Boat's stock image, records it on the thread with a cost row, and copies the project's environment values. A snapshot that fails to boot falls back to the stock image. Convex runs no Git.
- **Checkout.** The web route holds the GitHub token, so it prepares Git on the claimed machine while keeping it awake (`prepareThreadMachine` in `apps/web/src/lib/thread-machine-server.ts`): clone the base branch when missing, track every origin branch, keep a feature branch an earlier attempt prepared (`git config autopr.threadBranch`), or start it from the imported pull request's head, `origin/<feature>`, or `origin/<base>`. `threads.completeThreadMachineSetup` marks the thread ready only for the attempt and machine that did the work. Git status, diffs, terminal, desktop and recordings refuse a machine until it is ready.
- **Setup snapshots.** After a checkout from the default branch, when the project has no saved snapshot for that branch's `.autopr/setup.sh` blob hash (or it is older than seven days), the route triggers the `autopr-setup-snapshot` task, keyed so one request runs per project, setup hash, and current snapshot. The task boots a throwaway builder, clones the base, runs setup, saves a Boat saved snapshot (`POST /saved-snapshots`, then polls until `ready`), deletes the builder, and records the snapshot with `projects.recordSetupSnapshot`, which keeps the newest and returns the one to delete. Saved snapshots need a paid Boat plan; on the trial the save fails, the task logs it, and threads boot from the stock image.
- **Resolution.** Thread-scoped operations resolve `threadSandboxTarget(project, thread)`: the thread's machine for an own-machine thread, else the project's.
- **Deletion and recreation.** Deleting a thread claims it first, refuses a ready checkout with uncommitted or unpushed work, then deletes the machine. An hourly cron (`deleteIdleThreadMachines`) deletes machines Boat reports stopped or missing after 14 days asleep. When a turn finds its machine gone (`projectActions.forgetMissingThreadMachine`), the thread is reset and the next provisioning creates a new machine.

### 8. Binding a project sandbox
- The web route creates the project sandbox with the `autopr-<projectId>` name and the `autopr-project-id` label, clones the repository, then calls `projectActions.bindProvisionedSandbox`, which checks both and the checkout before `markSandboxReadyInternal`. Every failure before that is reported as `SANDBOX_BIND_FAILED` so callers can tell a rejected candidate (safe to delete) from a lost response.

## Consequences

- Boat-specific behaviour stays at the adapter boundary in `packages/agent/src/sandbox/`; callers pass a sandbox ID and nothing else.
- Removing the multi-provider driver removed the provider column from projects, threads, and cost rows. Deploying the change requires clearing documents written with those fields.
