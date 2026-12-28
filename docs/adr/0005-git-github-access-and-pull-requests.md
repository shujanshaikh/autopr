# ADR 0005: Git, GitHub access and pull requests

**Status:** Accepted.

## Decisions

- Deleting a thread machine deletes its feature branch, so deletion requires a clean checkout whose commits are all pushed.
- Branch-name clash checks compare lowercase names, so refs stay distinct on case-insensitive filesystems (`packages/backend/convex/lib/threadWorktree.ts`).
- The `GIT_ASKPASS` helper for server Git operations answers only the exact `https://github.com` prompts, so a remote repointed to another host never receives the token (`apps/web/src/lib/sandbox-git-server.ts`).
- The Autopr GitHub App needs "Expire user authorization tokens" turned on, so user tokens carry a refresh token and expire.
- Disconnecting revokes the access token, not the whole grant, so a token issued by a concurrent reconnect survives and reconnecting skips the consent screen (`apps/web/src/lib/github-app-user-server.ts`).
- Refreshes take turns under a Vault lease, because GitHub invalidates both the old refresh token and the old access token on every refresh.
- The agent pushes and opens pull requests as the user ("via Autopr") with a token that expires within eight hours.
- There is no bot fallback when the user has not connected GitHub, because a repository name on a project row does not prove the user has access to it.
- Git in a sandbox only ever uses the user's own token, so GitHub enforces that user's access to each repository. The App's installation tokens cover pull requests only and never enter a sandbox (`apps/web/src/lib/github-oauth-server.ts`).
- Any process in the sandbox can read the turn's GitHub token. This is the accepted trade-off for letting the agent run `git` and `gh` directly, bounded by the token's repository reach and lifetime.
- The Git status and pull refresh the base branch, the upstream and the branches already on the machine, and download no others, because fetching every branch of a large repository took 10 seconds or more. A plain `git fetch` still brings them all, and a machine with more than 100 branches keeps getting every branch, because Git matches each name against each branch. Known branches stay in the fetch because deletion counts a commit as pushed when any remote branch on the machine has it. Each name ends in `*`, so a branch deleted on the remote is pruned instead of failing the fetch (`apps/web/src/lib/sandbox-git-server.ts`).
- Every Git action except `commit` checks write access first, including `create_pr`, because its push phase publishes commits that are not on GitHub yet (`apps/web/src/lib/thread-git-workflow-server.ts`).
- Legacy commit statuses keep the first entry per context, because GitHub returns the newest status first (`apps/web/src/lib/github-api.ts`).
- PR screenshots link through the Convex route `/pr-screenshots/`, because R2 signed URLs last one hour and PR bodies live forever. The content hash is the capability (`packages/backend/convex/lib/screenshotArtifacts.ts`).
- The GitHub App subscribes to push events, so a base-branch push that conflicts with an idle PR wakes it.
- The server JWT key (`AUTOPR_SERVER_JWT_PRIVATE_KEY`) is as powerful as `WORKOS_API_KEY` and lives beside it.
- Autopilot wakes only on feedback from the PR author or accounts GitHub marks `OWNER`, `MEMBER`, or `COLLABORATOR`, and never from bots, so strangers cannot start paid turns (`apps/web/src/lib/autopilot-wake.ts`).
- Autopilot caps automatic turns per PR in addition to the per-head cap, because every published turn moves the head (`packages/backend/convex/lib/autopilot.ts`).
- The review agent posts `COMMENT` reviews only and never approves or requests changes on behalf of a human.
