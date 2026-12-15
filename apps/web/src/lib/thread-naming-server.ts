import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import {
  createSemanticFeatureBranch,
  DEFAULT_THREAD_TITLE,
  isTemporaryThreadFeatureBranch,
  readyThreadWorktree,
} from "@autopr/backend/convex/lib/threadWorktree";
import { MAX_THREAD_TITLE_MESSAGE_LENGTH } from "@autopr/shared/thread-title";
import { Effect, Option } from "effect";

import { ApiError, threadSandbox } from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { generateThreadNames } from "#/lib/generated-git-metadata";
import { GithubApi } from "#/lib/github-api";
import { GithubApp } from "#/lib/github-oauth-server";
import { openSandboxRepo, renameBranch } from "#/lib/sandbox-git-server";
import { threadGitLock } from "#/lib/thread-git-mutation-server";

interface ThreadContext {
  readonly project: Doc<"projects">;
  readonly thread: Doc<"threads">;
}

function provisionalThreadWorkspace(thread: Doc<"threads">) {
  return isTemporaryThreadFeatureBranch(thread.featureBranch, thread.threadId) ? readyThreadWorktree(thread) : null;
}

const claimBranchBeforeCheckout = Effect.fnUntraced(function* (project: Doc<"projects">, threadId: string, preferredBranch: string) {
  const token = yield* GithubApp.use((app) => app.repositoryToken(project.repoOwner, project.repoName));
  const takenBranches = yield* GithubApi.use((github) =>
    github.branchNamesStartingWith(token, project.repoOwner, project.repoName, preferredBranch));
  return yield* ConvexServer.use((convex) =>
    convex.mutation(api.threads.claimFeatureBranchBeforeCheckout, { threadId, preferredBranch, takenBranches }));
}, Effect.catch((error) => Effect.as(Effect.logWarning("Could not name the thread's branch before its checkout", error), null)));

const renameCheckedOutBranch = Effect.fnUntraced(function* (project: Doc<"projects">, threadId: string, sandboxId: string, preferredBranch: string) {
  const convex = yield* ConvexServer;
  yield* threadGitLock(threadId, "rename_branch");
  const thread = yield* convex.query(api.threads.get, { threadId });
  const workspace = thread ? provisionalThreadWorkspace(thread) : null;
  if (!thread || !workspace || thread.committedAt !== undefined || thread.pullRequest) return thread?.featureBranch;

  const githubToken = yield* GithubApp.use((app) => app.repositoryToken(project.repoOwner, project.repoName));
  yield* convex.mutation(api.threads.reserveThreadSandbox, { threadId, sandboxId });
  const repo = yield* openSandboxRepo({ sandboxId, path: workspace.worktreePath });
  const takenBranches = yield* convex.query(api.threads.listFeatureBranchesByProject, {
    projectId: project.projectId,
    excludeThreadId: threadId,
  });
  const renamed = yield* renameBranch(repo, { expectedBranch: workspace.featureBranch, preferredBranch, githubToken, takenBranches });
  const persisted = yield* convex.mutation(api.threads.updateGeneratedFeatureBranch, {
    threadId,
    expectedBranch: workspace.featureBranch,
    featureBranch: renamed.branch,
  });
  if (persisted) return renamed.branch;

  yield* renameBranch(repo, {
    expectedBranch: renamed.branch,
    preferredBranch: workspace.featureBranch,
    githubToken,
    resolveCollisions: false,
  });
  return yield* new ApiError({
    status: 500,
    code: "TITLE_GENERATION_FAILED",
    message: "The thread changed while its generated branch name was being saved.",
  });
}, Effect.scoped);

export const nameThread = Effect.fn("nameThread")(function* ({ project, thread }: ThreadContext, input: { message?: string }) {
  const { threadId } = thread;
  const convex = yield* ConvexServer;
  const regenerating = input.message === undefined;
  const message = input.message ?? (yield* convex.query(api.messages.getFirstUserMessageForTitle, { threadId })) ?? undefined;
  if (!message) {
    return yield* new ApiError({ status: 409, code: "THREAD_HAS_NO_MESSAGE", message: "Add a message before regenerating the thread title." });
  }

  const untitled = thread.title === DEFAULT_THREAD_TITLE;
  const names = regenerating || untitled
    ? yield* generateThreadNames({ projectId: project.projectId, threadId, message: message.slice(0, MAX_THREAD_TITLE_MESSAGE_LENGTH) })
    : { title: thread.title, branch: createSemanticFeatureBranch(thread.title) };
  const { title } = names;
  if (regenerating) {
    return { title, updated: yield* convex.mutation(api.threads.updateRegeneratedTitle, { threadId, title, expectedTitle: thread.title }) };
  }
  const updated = untitled && (yield* convex.mutation(api.threads.updateGeneratedTitle, { threadId, title }));

  const titled = yield* convex.query(api.threads.get, { threadId });
  if (!titled || !isTemporaryThreadFeatureBranch(titled.featureBranch, threadId)) return { title, updated };
  const claimed = readyThreadWorktree(titled) ? null : yield* claimBranchBeforeCheckout(project, threadId, names.branch);
  if (claimed) return { title, updated, branch: claimed };

  const latest = yield* convex.query(api.threads.get, { threadId });
  if (!latest || !provisionalThreadWorkspace(latest)) return { title, updated };
  const sandbox = yield* Effect.option(threadSandbox(latest));
  if (Option.isNone(sandbox)) return { title, updated };
  return { title, updated, branch: yield* renameCheckedOutBranch(project, threadId, sandbox.value.sandboxId, names.branch) };
});
