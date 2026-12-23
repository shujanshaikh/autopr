import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { ProjectRecord } from "@autopr/backend/convex/lib/projectListRow";
import {
  createGeneratedFeatureBranch,
  DEFAULT_THREAD_TITLE,
  isTemporaryThreadFeatureBranch,
  readyThreadWorktree,
} from "@autopr/backend/convex/lib/threadWorktree";
import { Effect } from "effect";

import { ApiError } from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { generateThreadNames } from "@autopr/runner/git-text";
import { userGitConventions } from "#/lib/git-conventions-server";
import { generateHarnessText } from "#/lib/harness-text-server";
import { GithubApi } from "#/lib/github-api";
import { GithubApp } from "#/lib/github-oauth-server";
import { openSandboxRepo, renameBranch } from "@autopr/runner/repo";
import { threadGitLock } from "#/lib/thread-git-mutation-server";

const claimBranchBeforeCheckout = Effect.fnUntraced(function* (project: ProjectRecord, threadId: string, preferredBranch: string) {
  const token = yield* GithubApp.use((app) => app.repositoryToken(project.repoOwner, project.repoName));
  const takenBranches = yield* GithubApi.use((github) =>
    github.branchNamesStartingWith(token, project.repoOwner, project.repoName, preferredBranch));
  return yield* ConvexServer.use((convex) =>
    convex.mutation(api.threads.claimFeatureBranchBeforeCheckout, { threadId, preferredBranch, takenBranches }));
}, Effect.catch((error) => Effect.as(Effect.logWarning("Could not name the thread's branch before its checkout", error), null)));

const renameCheckedOutBranch = Effect.fnUntraced(function* (project: ProjectRecord, threadId: string, preferredBranch: string) {
  const convex = yield* ConvexServer;
  yield* threadGitLock(threadId, "rename_branch");
  const thread = yield* convex.query(api.threads.get, { threadId });
  const workspace = thread && readyThreadWorktree(thread);
  if (
    !workspace || !thread.sandboxId || thread.committedAt !== undefined || thread.pullRequest
    || !isTemporaryThreadFeatureBranch(workspace.featureBranch, threadId)
  ) return thread?.featureBranch;

  const githubToken = yield* GithubApp.use((app) => app.repositoryToken(project.repoOwner, project.repoName));
  yield* convex.mutation(api.threads.reserveThreadSandbox, { threadId, sandboxId: thread.sandboxId });
  const repo = yield* openSandboxRepo({ sandboxId: thread.sandboxId, path: workspace.worktreePath });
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

export const nameThread = Effect.fn("nameThread")(function* (project: ProjectRecord, thread: Doc<"threads">, requestMessage?: string) {
  const { threadId } = thread;
  const convex = yield* ConvexServer;
  const regenerating = requestMessage === undefined;
  const message = requestMessage ?? (yield* convex.query(api.messages.getFirstUserMessageForTitle, { threadId })) ?? undefined;
  if (!message) {
    return yield* new ApiError({ status: 409, code: "THREAD_HAS_NO_MESSAGE", message: "Add a message before regenerating the thread title." });
  }

  const untitled = thread.title === DEFAULT_THREAD_TITLE;
  const conventions = yield* userGitConventions;
  const generate = generateThreadNames({ write: generateHarnessText, threadId, message, conventions });
  const names = regenerating || untitled ? yield* generate : undefined;
  const title = names?.title ?? thread.title;
  if (regenerating) {
    return { title, updated: yield* convex.mutation(api.threads.updateRegeneratedTitle, { threadId, title, expectedTitle: thread.title }) };
  }
  const updated = untitled && (yield* convex.mutation(api.threads.updateGeneratedTitle, { threadId, title }));

  const latest = yield* convex.query(api.threads.get, { threadId });
  if (!latest || !isTemporaryThreadFeatureBranch(latest.featureBranch, threadId)) return { title, updated };
  const preferredBranch = names?.branch ?? (conventions.branchNaming === "static"
    ? createGeneratedFeatureBranch(thread.title, "static")
    : (yield* generate).branch);
  const claimed = readyThreadWorktree(latest) ? null : yield* claimBranchBeforeCheckout(project, threadId, preferredBranch);
  return { title, updated, branch: claimed ?? (yield* renameCheckedOutBranch(project, threadId, preferredBranch)) };
});
