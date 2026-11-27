# ADR 0005: Git Worktrees and Pull Request Workflows

**Status:** Accepted

## Context

Each thread operates either in an isolated Git worktree on a feature branch or in the project's shared checkout. Multiple background jobs (auto-titling, branch renaming, phased commit/push/PR workflows, status polls) touch Git and GitHub concurrently and must never lose local commits, leak GitHub tokens, or display misleading diffs.

## Decisions

### 1. Worktree vs shared-checkout thread modes
- **Legacy mode inference:** When `thread.workspaceMode` is unset on historical threads, infer `"worktree"` if `featureBranch` or `worktreePath` is populated, else `"checkout"` (`packages/backend/convex/lib/threadWorktree.ts`).
- **Live resolution for checkout mode:** Checkout-mode threads can change branches directly in a terminal, so `persistedThreadWorkspace` returns `null` (forcing live inspection) and `baseBranch` defaults to `project.defaultBranch` rather than the branch active when the thread started (`apps/web/src/lib/api-route-server.ts`, `packages/backend/convex/lib/threadWorkspaces.ts`).
- **Strict vs legacy-tolerant worktree coordinates:** Backend provisioning (`readyThreadWorktree`) strictly requires `worktreeStatus === "ready"` plus `baseBranch`, `featureBranch`, `worktreePath`, and `headSha`, whereas web read paths accept legacy persisted worktrees missing `worktreeStatus` or `headSha`.
- **Feature-branch preservation & collision safety:** Cleaning up a clean worktree always leaves the feature branch intact because it may hold unpushed commits. Generated branch collision checks normalize to lowercase for cross-filesystem Git ref safety. When `git worktree add` fails during a retry, Autopr re-reads Git's authoritative worktree list before treating the race as a failure; reservation cleanup failures are swallowed in favor of surfacing the root provisioning error (TTL cleans up the reservation).

### 2. Sandbox Git execution and credential isolation
- **Ephemeral `GIT_ASKPASS`:** GitHub tokens are delivered via a short-lived `GIT_ASKPASS` helper inside a `chmod 700` temp directory—never written to `.git/config` or Git's environment—and cleanup failure fails the operation (`apps/web/src/lib/sandbox-git-server.ts`).
- **Daytona linked-worktree CLI staging:** Linked-worktree staging uses Git CLI (`git add --all -- .`) rather than Daytona's high-level Git API, because Daytona's API can stage blob objects invisible to subsequent CLI commits (`invalid object 100644`).
- **PR worktree retry tracking refs:** When retrying with an existing local branch whose remote-tracking ref was pruned, fetch the PR head ref before setting upstream so local commits are preserved.

### 3. Concurrency leases, auto-titling, and retry contracts
- **30-minute Git mutation lease:** Thread Git mutation leases expire after 30 minutes (`GIT_MUTATION_LEASE_MS`) so a crashed workflow cannot permanently wedge the thread (`packages/backend/convex/threads.ts`).
- **HTTP 425 lock-conflict contract:** The thread title/branch-rename route returns HTTP `425 Too Early` on `ThreadGitMutationConflictError`, and `packages/shared/src/retryable-status.ts` includes `425` so web and mobile retry automatically.
- **Metadata job isolation & CAS renaming:** Background title/branch jobs never provision or join a worktree; they defer until startup has provisioned the provisional branch (`apps/web/src/routes/api/project/$projectId/thread/$threadId.ts`). `DEFAULT_THREAD_TITLE` (`"New thread"`) marks unnamed threads, and `setThreadTitle` uses `expectedTitle` compare-and-swap so AI-generated titles never overwrite manual renames (`packages/backend/convex/threads.ts`).

### 4. Diffs, GitHub API safety, and PR workflows
- **Authoritative Git diff merging & path allowlisting:** `thread-diff.ts` merges persisted per-message tool diffs with live Git status and overrides line counts with Git's final counts (preventing double-counting across repeated edits to one file). Single-file diff reads validate the requested path against `git status --porcelain` so arbitrary sandbox files cannot be read (`apps/web/src/lib/thread-git-status-server.ts`).
- **PR workflow edge cases:** `create_pr` skips push write-access checks because its push phase only verifies the branch already exists on GitHub (`apps/web/src/lib/thread-git-workflow-server.ts`). If `createPullRequest` fails in flight, the workflow checks GitHub for an already-opened PR on the branch before failing.
- **GitHub API invariants (`apps/web/src/lib/github-api.ts`, `pull-request-review.ts`):**
  - Paginated PR file reads verify the head SHA and return 409 if the head moved so file lists from different commits are never mixed or mis-cached.
  - Legacy commit statuses keep the first entry per `context` because GitHub returns newest statuses first.
  - Subsequent `commented` reviews never overwrite an existing `approved`, `changes_requested`, or `dismissed` review state.
  - Collaborator permission checks disable HTTP redirects (`redirect: "error"`) so OAuth tokens never follow redirects off the repository permission endpoint.

### 5. PR autopilot: webhooks wake the thread until the PR is done
- **Done gate:** `pullRequestReadiness` (`packages/backend/convex/lib/autopilot.ts`) is the single rule. A PR is `done` only when no check failed or is pending, the latest review from every reviewer is not `changes_requested`, no non-outdated review thread is unresolved, and GitHub reports it mergeable. Otherwise it names one reason, in order: conflict, CI, review (`needs_fix`), or pending checks/mergeability (`waiting`). Merged counts as done; closed stops the loop. The readiness and a derived label live on `thread.autopilot` and show next to the Git status (web header pill, mobile PR pill and Git menu).
- **Wake signal:** The Autopr GitHub App's webhook posts to `/api/github/webhook`. The route verifies `X-Hub-Signature-256` with `GITHUB_WEBHOOK_SECRET`, maps the event to `owner/repo#number`, and triggers the `autopr-autopilot` task with the delivery id as idempotency key, a per-PR concurrency key, and a 10-second debounce so bursts (one `check_run` per job) collapse into one evaluation. The task re-reads the PR from GitHub with a read-only installation token instead of trusting the payload, so every event just means "look again".
- **Running without a browser:** The turn start lives in `startThreadAgentTurn` (`apps/web/src/lib/agent-turn-start-server.ts`); the user route only decodes and maps responses, so its auth is unchanged. Autopilot runs the same code as the thread's owner by swapping in `WorkOSSession.layerOwner(userId)`: Convex calls carry a 5-minute ES256 JWT signed with `AUTOPR_SERVER_JWT_PRIVATE_KEY` (Convex trusts it through the `autopr-server` custom JWT provider built from `AUTOPR_SERVER_JWKS`), and model credentials resolve from the owner's Codex/Grok vault records exactly as when the browser has no cookie. The same key signs an `autopr:server` principal that may only call `autopilot.threadsForPullRequest` (cross-user PR lookup). The key is as powerful as `WORKOS_API_KEY` and lives beside it.
- **Wake message and publishing:** A wake is a user-role message with `metadata.autopilot`, labelled "Sent automatically by Autopr autopilot" in both clients. CI wakes reuse `buildFixCiPrompt` (full CI details still arrive through the per-turn PR context); review wakes quote new comments with author, path and line inside a `<review-feedback>` fence marked as untrusted; conflict wakes first fetch the base branch with the installation token. When an automatic turn ends, the agent task hands off to the autopilot task, which runs the normal `commit_push` Git workflow as the owner and then evaluates the PR again.
- **Loop guards:** Wakes are keyed per kind: `ci:<head>`, `conflict:<head>`, and `review:<newest comment>` (comments newer than `feedbackCursor` only, so new feedback on the same head still wakes). A wake that finds a run active sets `pendingWake`; the agent task's run-end mutation returns a follow-up and the task re-evaluates, so wakes are neither lost nor run in parallel. Runs ended by other paths (user stop, session transport) leave the flag for the next event. Three automatic turns on one head without a new head mark the thread `needsUser` and stop waking until the head moves or the user toggles autopilot. Autopilot starts on for PRs Autopr opens; the header pill or mobile Git menu turns it off or on.

## Consequences

- Git credentials stay off disk and out of configs, worktree races resolve against Git's authoritative registry, and PR/diff metadata stays accurate across retries and concurrent edits.
- Open PRs keep converging without a human relaying CI output or review comments, and every automatic turn is visible, bounded, and stoppable per thread.
