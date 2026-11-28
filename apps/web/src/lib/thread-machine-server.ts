import "@tanstack/react-start/server-only";

import { shellQuote } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { threadMachineContext, threadOwnsMachine, threadSandboxTarget } from "@autopr/backend/convex/lib/threadMachine";
import { Effect, Option, type Redacted } from "effect";

import { ApiError, orApiError, persistedThreadWorkspace, resolveThreadWorkspace } from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { currentUserGithubToken, GithubApp } from "#/lib/github-oauth-server";
import { openSandboxRepo, type SandboxRepo } from "#/lib/sandbox-git-server";

type Workspace = Effect.Success<ReturnType<typeof resolveThreadWorkspace>>;

const reloadThread = (threadId: string) => Effect.gen(function* () {
  const thread = yield* ConvexServer.use((convex) => convex.query(api.threads.get, { threadId }));
  if (!thread) return yield* new ApiError({ status: 404, code: "THREAD_NOT_FOUND", message: "Thread not found." });
  return thread;
});

const text = (result: { output: string }) => result.output.trim();

const fastForwardToBase = Effect.fnUntraced(function* (repo: SandboxRepo, env: Record<string, string>, baseBranch: string) {
  const remoteBase = `refs/remotes/origin/${baseBranch}`;
  yield* repo.git(`fetch --no-tags origin ${shellQuote(`+refs/heads/${baseBranch}:${remoteBase}`)}`, { env });
  const head = text(yield* repo.git("rev-parse HEAD"));
  const localBase = text(yield* repo.git(`rev-parse --verify --quiet ${shellQuote(`refs/heads/${baseBranch}`)}`, { allowFailure: true }));
  if (head === localBase) yield* repo.git(`merge -q --ff-only ${shellQuote(remoteBase)}`);
  return undefined;
});

const restoreFeatureBranch = Effect.fnUntraced(function* (
  repo: SandboxRepo,
  env: Record<string, string>,
  workspace: Workspace,
) {
  const { featureBranch, baseBranch } = workspace;
  const lost = "This thread's previous machine was deleted after 14 days asleep, so a new one was created.";
  const pushed = text(yield* repo.git(`ls-remote --heads origin ${shellQuote(`refs/heads/${featureBranch}`)}`, { env }));
  if (!pushed) {
    yield* fastForwardToBase(repo, env, baseBranch);
    return `${lost} The branch ${featureBranch} was never pushed, so all of its earlier work was lost and it starts again from ${baseBranch}. Tell the user.`;
  }
  const remoteFeature = `refs/remotes/origin/${featureBranch}`;
  const refspec = `+refs/heads/${featureBranch}:${remoteFeature}`;
  const tracked = text(yield* repo.git("config --get-all remote.origin.fetch", { allowFailure: true })).split("\n");
  if (!tracked.includes(refspec)) yield* repo.git(`config --add remote.origin.fetch ${shellQuote(refspec)}`);
  yield* repo.git(`fetch --no-tags origin ${shellQuote(refspec)}`, { env });
  yield* repo.git(`checkout -q -B ${shellQuote(featureBranch)} ${shellQuote(remoteFeature)}`);
  yield* repo.git(`branch -q --set-upstream-to=${shellQuote(`origin/${featureBranch}`)}`);
  const sha = text(yield* repo.git("rev-parse --short HEAD"));
  return `${lost} The branch ${featureBranch} was restored from origin at ${sha}; commits and changes that were never pushed are gone. Tell the user if that matters for this task.`;
});

const restoring = new ApiError({
  status: 409,
  code: "THREAD_MACHINE_RESTORING",
  message: "This thread's new machine is still restoring its branch from GitHub. Try again in a moment.",
});

const syncThreadMachine = Effect.fnUntraced(function* (project: Doc<"projects">, thread: Doc<"threads">, workspace: Workspace) {
  const sync = thread.sandboxSync;
  const sandbox = threadSandboxTarget(project, thread);
  if (!sync || !sandbox) return undefined;
  const { sandboxId } = sandbox;
  const convex = yield* ConvexServer;
  if (!(yield* convex.mutation(api.threads.claimThreadMachineSync, { threadId: thread.threadId, sandboxId }))) {
    return sync === "restore" ? yield* restoring : undefined;
  }
  const release = convex.mutation(api.threads.releaseThreadMachineSync, { threadId: thread.threadId, sandboxId }).pipe(Effect.ignore);
  return yield* Effect.gen(function* () {
    const repo = yield* openSandboxRepo({ ...sandbox, path: workspace.worktreePath });
    const token: Redacted.Redacted<string> | undefined = Option.getOrUndefined(yield* Effect.option(
      GithubApp.use((app) => app.repositoryToken(project.repoOwner, project.repoName)).pipe(
        Effect.catch(() => currentUserGithubToken),
      ),
    ));
    const note = yield* repo.withGitAuth(token, (env) =>
      sync === "restore" ? restoreFeatureBranch(repo, env, workspace) : fastForwardToBase(repo, env, workspace.baseBranch));
    const headSha = text(yield* repo.git("rev-parse HEAD"));
    const upstream = yield* repo.git("rev-parse --abbrev-ref --symbolic-full-name '@{upstream}'", { allowFailure: true });
    yield* convex.mutation(api.threads.completeThreadMachineSync, {
      threadId: thread.threadId,
      sandboxId,
      headSha,
      upstreamBranch: upstream.exitCode === 0 ? text(upstream) || undefined : undefined,
    });
    return note;
  }).pipe(Effect.tapError(() => release));
});

export const prepareThreadMachine = Effect.fn("prepareThreadMachine")(function* (project: Doc<"projects">, initial: Doc<"threads">) {
  let thread = initial;
  if (threadOwnsMachine(thread) && thread.sandboxId) {
    yield* ConvexServer.use((convex) => convex.action(api.projectActions.forgetMissingThreadMachine, {
      projectId: project.projectId,
      threadId: thread.threadId,
    }));
    thread = yield* reloadThread(thread.threadId);
  }
  const persisted = persistedThreadWorkspace(thread);
  const workspace = yield* resolveThreadWorkspace(project.projectId, thread).pipe(orApiError({
    status: 409,
    code: "THREAD_WORKSPACE_NOT_READY",
    message: "Could not prepare the thread workspace.",
  }));
  if (!persisted) thread = yield* reloadThread(thread.threadId);

  const sandbox = threadSandboxTarget(project, thread);
  if (!sandbox) return yield* new ApiError({ status: 409, code: "THREAD_MACHINE_NOT_READY", message: "The thread machine is not ready." });
  yield* ConvexServer.use((convex) => convex.mutation(api.threads.reserveThreadSandbox, {
    threadId: thread.threadId,
    sandboxId: sandbox.sandboxId,
  })).pipe(orApiError({
    status: 409,
    code: "THREAD_MACHINE_UNAVAILABLE",
    message: "The thread machine is busy. Try again shortly.",
  }));

  const note = yield* syncThreadMachine(project, thread, workspace).pipe(
    Effect.catch((error) => error === restoring
      ? Effect.fail(restoring)
      : thread.sandboxSync === "restore"
      ? Effect.fail(new ApiError({
          status: 409,
          code: "THREAD_MACHINE_RESTORE_FAILED",
          message: "Could not restore this thread's branch from GitHub onto its new machine. Try again.",
        }))
      : Effect.logWarning("Could not refresh the thread machine from origin", error).pipe(Effect.as(undefined))),
  );
  return {
    thread,
    workspace,
    sandbox,
    machineContext: [threadMachineContext(thread), note].filter(Boolean).join("\n"),
  };
});
