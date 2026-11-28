import "@tanstack/react-start/server-only";

import { keepSandboxAwake, Sandboxes, sandboxDefaultWorkDir, shellQuote } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { setupSnapshotStale, threadMachineContext, threadOwnsMachine, threadSandboxTarget } from "@autopr/backend/convex/lib/threadMachine";
import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { Cause, Clock, Effect, Option } from "effect";

import { ApiError, orApiError, resolveThreadWorkspace } from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken, GithubApp, safeErrorMessage } from "#/lib/github-oauth-server";
import { openSandboxRepo, SandboxGitCommandError, type SandboxRepo } from "#/lib/sandbox-git-server";
import { SETUP_SNAPSHOT_TASK_ID } from "#/lib/trigger-agent-contract";
import { WorkOSSession } from "#/lib/workos-session";
import type { setupSnapshotTask } from "#/trigger/setup-snapshot";

type Claim = Extract<
  Effect.Success<ReturnType<typeof provisionThreadMachine>>,
  { status: "claimed" }
>;

const SETUP_SCRIPT = ".autopr/setup.sh";
const PREPARED_BRANCH = "autopr.threadBranch";

const text = (result: { output: string }) => result.output.trim();

const provisionThreadMachine = (projectId: string, threadId: string) =>
  ConvexServer.use((convex) => convex.action(api.projectActions.provisionThreadMachine, { projectId, threadId }));

const repositoryToken = (fullName: string) =>
  Effect.option(GithubApp.use((app) => app.repositoryTokenForFullName(fullName)).pipe(
    Effect.catch(() => currentUserGithubToken),
  )).pipe(Effect.map(Option.getOrUndefined));

export const setupScriptHash = (repo: SandboxRepo, baseBranch: string) =>
  repo.git(`rev-parse --verify --quiet ${shellQuote(`refs/remotes/origin/${baseBranch}:${SETUP_SCRIPT}`)}`, { allowFailure: true })
    .pipe(Effect.map((result) => result.exitCode === 0 ? text(result) : "none"));

const fetchBranch = (repo: SandboxRepo, env: Record<string, string>, remote: string, branch: string) =>
  repo.git(`fetch --no-tags --force ${shellQuote(remote)} ${shellQuote(`+refs/heads/${branch}:refs/remotes/${remote}/${branch}`)}`, { env });

const startingPoint = Effect.fnUntraced(function* (
  repo: SandboxRepo,
  env: Record<string, string>,
  thread: Doc<"threads">,
  baseBranch: string,
) {
  const base = { start: `refs/remotes/origin/${baseBranch}`, upstream: undefined, note: undefined };
  const { featureBranch } = thread;
  if (!featureBranch || (!thread.headSha && !thread.upstreamBranch)) return base;
  const remote = yield* repo.git(`ls-remote --exit-code --heads origin ${shellQuote(`refs/heads/${featureBranch}`)}`, { env, allowFailure: true });
  if (remote.exitCode === 2) {
    return { ...base, note: `The branch ${featureBranch} was never pushed, so this machine starts it again from ${baseBranch} without that work. Tell the user.` };
  }
  if (remote.exitCode !== 0) return yield* new SandboxGitCommandError({ message: "Could not check origin for the thread's branch." });
  yield* fetchBranch(repo, env, "origin", featureBranch);
  return {
    start: `refs/remotes/origin/${featureBranch}`,
    upstream: `refs/remotes/origin/${featureBranch}`,
    note: `The branch ${featureBranch} was restored from origin; changes that were never pushed are not on this machine. Tell the user if that matters for this task.`,
  };
});

const pullRequestStartingPoint = Effect.fnUntraced(function* (project: Doc<"projects">, repo: SandboxRepo, thread: Doc<"threads">, baseBranch: string) {
  const { pullRequestNumber } = thread;
  if (!pullRequestNumber || !thread.githubPullRequestHeadRepository) return undefined;
  const userToken = yield* currentUserGithubToken;
  const pullRequest = yield* GithubApi.use((github) => github.resolvePullRequest(userToken, project.repoOwner, project.repoName, pullRequestNumber)).pipe(
    Effect.map(Option.some),
    Effect.catchIf((error) => error._tag === "GithubApiError" && error.status === 410, () => Effect.succeedNone),
  );
  if (Option.isNone(pullRequest) || !pullRequest.value.head.branchAvailable) {
    return {
      start: `refs/remotes/origin/${baseBranch}`,
      upstream: undefined,
      note: `The pull request's head branch no longer exists on GitHub, so this machine starts from ${baseBranch}. Tell the user.`,
    };
  }
  const { repositoryFullName, branch: headBranch } = pullRequest.value.head;
  const remote = `autopr-pr-${pullRequestNumber}`;
  const url = `https://github.com/${repositoryFullName}.git`;
  const exists = yield* repo.git(`remote get-url ${shellQuote(remote)}`, { allowFailure: true });
  yield* repo.git(`remote ${exists.exitCode === 0 ? "set-url" : "add"} ${shellQuote(remote)} ${shellQuote(url)}`);
  yield* repo.withGitAuth(userToken, (env) => fetchBranch(repo, env, remote, headBranch));
  const branch = `refs/remotes/${remote}/${headBranch}`;
  const note = thread.headSha
    ? "This machine starts from the pull request's current head; changes that were never pushed are not on this machine. Tell the user if that matters for this task."
    : undefined;
  return { start: branch, upstream: branch, note };
});

const checkoutThreadBranch = Effect.fnUntraced(function* (project: Doc<"projects">, thread: Doc<"threads">, claim: Claim) {
  const { sandbox } = yield* Sandboxes.use((sandboxes) => sandboxes.connect({ provider: claim.sandboxProvider, sandboxId: claim.sandboxId }));
  yield* keepSandboxAwake(sandbox);
  const repo = yield* openSandboxRepo({ sandboxId: claim.sandboxId, sandboxProvider: claim.sandboxProvider, path: claim.worktreePath });
  const parent = claim.worktreePath.slice(0, claim.worktreePath.lastIndexOf("/")) || sandboxDefaultWorkDir(claim.sandboxProvider);
  const { baseBranch, featureBranch } = claim;
  const token = yield* repositoryToken(project.repoFullName);

  const resume = yield* repo.withGitAuth(token, Effect.fnUntraced(function* (env) {
    const cloned = yield* repo.run(`test -d ${shellQuote(`${claim.worktreePath}/.git`)}`, { cwd: parent });
    if (cloned.exitCode !== 0) {
      yield* repo.git(
        `clone --branch ${shellQuote(baseBranch)} --single-branch -- ${shellQuote(project.cloneUrl)} ${shellQuote(claim.worktreePath)}`,
        { cwd: parent, env, failureMessage: "Could not clone the repository onto the thread machine." },
      );
    }
    yield* repo.git("remote set-branches origin '*'");
    yield* fetchBranch(repo, env, "origin", baseBranch);
    const prepared = yield* repo.git(`config --get ${PREPARED_BRANCH}`, { allowFailure: true });
    return text(prepared) === featureBranch;
  }));

  const chosen = resume
    ? undefined
    : (yield* pullRequestStartingPoint(project, repo, thread, baseBranch))
      ?? (yield* repo.withGitAuth(token, (env) => startingPoint(repo, env, thread, baseBranch)));
  if (chosen) {
    const marker = '"$(git rev-parse --absolute-git-dir)/autopr-setup.done"';
    yield* repo.run(`if [ -n "$(git status --porcelain)" ]; then rm -f ${marker}; fi`);
    yield* repo.git("reset -q --hard");
    yield* repo.git("clean -fdq");
    yield* repo.git(`checkout -q --no-track --ignore-other-worktrees -B ${shellQuote(featureBranch)} ${shellQuote(chosen.start)}`);
    yield* repo.git(chosen.upstream ? `branch -q --set-upstream-to=${shellQuote(chosen.upstream)}` : "branch -q --unset-upstream", {
      allowFailure: !chosen.upstream,
    });
    yield* repo.git(`config ${PREPARED_BRANCH} ${shellQuote(featureBranch)}`);
  } else {
    yield* repo.git(`checkout -q ${shellQuote(featureBranch)}`);
  }

  const upstream = yield* repo.git("rev-parse --abbrev-ref --symbolic-full-name '@{upstream}'", { allowFailure: true });
  return {
    repo,
    headSha: text(yield* repo.git("rev-parse HEAD")),
    upstreamBranch: upstream.exitCode === 0 ? text(upstream) || undefined : undefined,
    note: chosen?.note,
  };
});

const requestSetupSnapshot = Effect.fnUntraced(function* (project: Doc<"projects">, repo: SandboxRepo, claim: Claim) {
  if (claim.baseBranch !== project.defaultBranch) return;
  if (!(yield* Sandboxes.use((sandboxes) => sandboxes.snapshotCapable(claim.sandboxProvider)))) return;
  const setupHash = yield* setupScriptHash(repo, claim.baseBranch);
  if (!setupSnapshotStale(project, setupHash, yield* Clock.currentTimeMillis)) return;
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  yield* Effect.tryPromise(async () => tasks.trigger<typeof setupSnapshotTask>(SETUP_SNAPSHOT_TASK_ID, {
    authorId: auth.user.id,
    organizationId: auth.organizationId,
    projectId: project.projectId,
    baseBranch: claim.baseBranch,
  }, {
    idempotencyKey: await idempotencyKeys.create(
      ["setup-snapshot", project.projectId, claim.sandboxProvider, setupHash, project.setupSnapshot?.snapshotId ?? "none"],
      { scope: "global" },
    ),
    idempotencyKeyTTL: "1h",
  }));
});

const prepareOwnedMachine = Effect.fnUntraced(function* (project: Doc<"projects">, thread: Doc<"threads">) {
  const convex = yield* ConvexServer;
  if (thread.sandboxId) {
    yield* convex.action(api.projectActions.forgetMissingThreadMachine, { projectId: project.projectId, threadId: thread.threadId });
  }
  const provisioned = yield* provisionThreadMachine(project.projectId, thread.threadId);
  if (provisioned.status === "ready") return { workspace: provisioned.workspace, note: undefined };
  if (provisioned.status === "provisioning") {
    return yield* new ApiError({
      status: 409,
      code: "THREAD_MACHINE_PREPARING",
      message: "This thread's machine is still being prepared. Try again in a moment.",
    });
  }

  const claim = provisioned;
  const oldWorktree = thread.headSha && thread.worktreePath && thread.worktreePath !== claim.worktreePath ? thread.worktreePath : undefined;
  const checkedOut = yield* Effect.gen(function* () {
    const latest = (yield* convex.query(api.threads.get, { threadId: thread.threadId })) ?? thread;
    const checkedOut = yield* checkoutThreadBranch(project, latest, claim).pipe(Effect.scoped);
    const completed = yield* convex.mutation(api.threads.completeThreadMachineSetup, {
      threadId: thread.threadId,
      attemptId: claim.attemptId,
      sandboxId: claim.sandboxId,
      worktreePath: claim.worktreePath,
      headSha: checkedOut.headSha,
      upstreamBranch: checkedOut.upstreamBranch,
    });
    if (!completed) {
      return yield* new ApiError({ status: 409, code: "THREAD_MACHINE_CHANGED", message: "The thread machine changed. Try again." });
    }
    return checkedOut;
  }).pipe(
    Effect.onError((cause) => convex.mutation(api.threads.failThreadMachineSetup, {
      threadId: thread.threadId,
      attemptId: claim.attemptId,
      sandboxId: claim.sandboxId,
      error: safeErrorMessage(Cause.squash(cause), "Could not prepare the thread machine."),
    }).pipe(Effect.ignore)),
    orApiError({ status: 409, code: "THREAD_MACHINE_SETUP_FAILED", message: "Could not prepare this thread's machine. Try again." }),
  );
  const replaced = oldWorktree
    ? `This thread now runs on its own machine. Its old worktree at ${oldWorktree} stays on the project machine and was not copied.`
    : thread.headSha ? "This thread's previous machine was deleted, so a new one was created." : undefined;
  yield* requestSetupSnapshot(project, checkedOut.repo, claim).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not request a project setup snapshot", cause)),
  );
  return {
    workspace: {
      workspaceMode: "worktree" as const,
      baseBranch: claim.baseBranch,
      featureBranch: claim.featureBranch,
      worktreePath: claim.worktreePath,
      headSha: checkedOut.headSha,
      upstreamBranch: checkedOut.upstreamBranch,
    },
    note: [replaced, checkedOut.note].filter(Boolean).join(" ") || undefined,
  };
});

export const prepareThreadMachine = Effect.fn("prepareThreadMachine")(function* (project: Doc<"projects">, initial: Doc<"threads">) {
  const convex = yield* ConvexServer;
  const prepared = threadOwnsMachine(initial)
    ? yield* prepareOwnedMachine(project, initial).pipe(orApiError({
        status: 409,
        code: "THREAD_MACHINE_NOT_READY",
        message: "Could not prepare this thread's machine. Try again.",
      }))
    : {
        workspace: yield* resolveThreadWorkspace(project.projectId, initial).pipe(orApiError({
          status: 409,
          code: "THREAD_WORKSPACE_NOT_READY",
          message: "Could not prepare the thread workspace.",
        })),
        note: undefined,
      };
  const thread = (yield* convex.query(api.threads.get, { threadId: initial.threadId })) ?? initial;
  const sandbox = threadSandboxTarget(project, thread);
  if (!sandbox) return yield* new ApiError({ status: 409, code: "THREAD_MACHINE_NOT_READY", message: "The thread machine is not ready." });
  yield* convex.mutation(api.threads.reserveThreadSandbox, { threadId: thread.threadId, sandboxId: sandbox.sandboxId }).pipe(orApiError({
    status: 409,
    code: "THREAD_MACHINE_UNAVAILABLE",
    message: "The thread machine is busy. Try again shortly.",
  }));
  return {
    thread,
    workspace: prepared.workspace,
    sandbox,
    machineContext: [threadMachineContext(thread), prepared.note].filter(Boolean).join("\n"),
  };
});
