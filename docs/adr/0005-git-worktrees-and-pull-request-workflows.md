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
- **Workspace artifacts never commit:** Commit-phase staging adds `:(exclude).autopr/artifacts` to its pathspec and then resets that path in the index, so agent screenshots stay out of commits even when the directory's own `.gitignore` is missing or an agent force-added them (`apps/web/src/lib/sandbox-git-server.ts`).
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

### 5. Screenshots in pull requests
- **Uploaded when the PR is created:** When the `pull_request` phase opens a new PR, it calls `recordingArtifactActions.uploadScreenshots`, which reads the 6 newest image files (PNG, JPEG, GIF, WebP, up to 5 MiB each) from the thread's `.autopr/artifacts/<threadId>/` in its workspace and appends them to the body in capture order under `## Screenshots`. A failed upload, or one that takes longer than 30 seconds, is logged and the PR opens without the section. An existing PR is never edited.
- **Same path as demo recordings:** Demo recordings never reached PRs; they play in the app through signed URLs. Screenshots reuse that machinery instead of a parallel one: `RecordingUploads.uploadScreenshots` stores them through the same `recordingArtifacts` attempt protocol and R2 storage, as rows with `recordingId = screenshot-<sha256>`, so retries are idempotent and thread deletion cascades to the objects (`packages/backend/convex/lib/recordingUploads.ts`).
- **Stable public links:** R2 URLs are signed for an hour, too short for a PR body. The PR links to the Convex HTTP route `GET /pr-screenshots/<threadId>/<sha256>` (`packages/backend/convex/http.ts`), which redirects to a fresh signed URL only for an uploaded screenshot row. The content hash is the capability: anyone who can see the PR can see its screenshots, and deleting the thread breaks the links.

## Consequences

- Git credentials stay off disk and out of configs, worktree races resolve against Git's authoritative registry, and PR/diff metadata stays accurate across retries and concurrent edits.
