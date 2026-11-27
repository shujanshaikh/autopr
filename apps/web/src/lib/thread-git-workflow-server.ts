import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import {
  phasesForGitWorkflowAction,
  type GitWorkflowAction,
  type GitWorkflowPhase,
} from "@autopr/backend/convex/lib/gitWorkflow";
import { resolveGithubPullRequestHead } from "@autopr/backend/convex/lib/githubPullRequest";
import { DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { Clock, Effect, Exit, Redacted, Schema } from "effect";
import type { HttpServerRequest } from "effect/http";

import {
  ApiError,
  failureCause,
  flatErrorResponse,
  orApiError,
  type ReadySandbox,
  resolveThreadWorkspace,
} from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import {
  generateBranchName,
  generateCommitAndBranchName,
  generateCommitMessage,
  generatePullRequestContent,
} from "#/lib/generated-git-metadata";
import { redactGitDiagnostic } from "#/lib/git-diagnostics";
import {
  executeResumableGitWorkflow,
  failedGitWorkflowPhase,
  GitWorkflowPhaseError,
  type GitWorkflowPhaseHandlers,
} from "#/lib/git-workflow-runner";
import { GithubApi, GithubConnectionError } from "#/lib/github-api";
import { currentUserGithubToken, GithubAccount, GithubApp, safeErrorMessage } from "#/lib/github-oauth-server";
import {
  commitStagedChanges,
  createFeatureBranch,
  inspectRepo,
  openSandboxRepo,
  prepareCommit,
  pullBranch,
  pushBranchIfNeeded,
  readPullRequestContext,
  SandboxGitCommandError,
  SandboxNoChangesError,
  validateStagedChanges,
} from "#/lib/sandbox-git-server";
import { ThreadGitMutationConflictError, threadGitLock } from "#/lib/thread-git-mutation-server";
import { Unauthorized, WorkOSSession } from "#/lib/workos-session";

/** What generating commit, branch and pull request text needs from the request's services. */
type MetadataServices = Effect.Services<ReturnType<typeof generatePullRequestContent>>;

export type GitWorkflowRequest = {
  operationId: string;
  action: GitWorkflowAction;
  commitMessage?: string;
};

/** A workflow step outside Git and GitHub failed. */
class GitWorkflowError extends Schema.TaggedError<GitWorkflowError>()("GitWorkflowError", {
  message: Schema.String,
}) {}

/** The operation failed before its first phase ran; `failure` is already recorded. */
class GitWorkflowNotStarted extends Schema.TaggedError<GitWorkflowNotStarted>()("GitWorkflowNotStarted", {
  failure: GitWorkflowPhaseError,
}) {}

/** The single mapping from a failure in `phase` to what the operation records and returns. */
function toPhaseError(failure: unknown, phase: GitWorkflowPhase) {
  const error = failureCause(failure);
  if (error instanceof GitWorkflowPhaseError) return error;
  if (error instanceof SandboxNoChangesError) {
    return new GitWorkflowPhaseError({
      code: "NO_CHANGES",
      message: error.message,
      retryable: false,
      recoveryAction: "Make a change in the thread workspace, then start a new Git operation.",
    });
  }
  if (error instanceof SandboxGitCommandError) {
    return new GitWorkflowPhaseError({
      code: phase === "commit" ? "GIT_HOOK_FAILED" : "GIT_COMMAND_FAILED",
      message: error.message,
      diagnostics: error.diagnostics,
      recoveryAction: phase === "commit"
        ? "Fix the hook failure in the thread workspace, then retry this operation."
        : "Resolve the Git diagnostic, then retry this operation.",
    });
  }
  if (error instanceof Unauthorized) {
    return new GitWorkflowPhaseError({
      code: "UNAUTHORIZED",
      message: error.message,
      recoveryAction: "Sign in again, then retry this operation.",
    });
  }
  if (error instanceof GithubConnectionError) {
    return new GitWorkflowPhaseError({
      code: "GITHUB_NOT_CONNECTED",
      message: error.message,
      recoveryAction: "Reconnect GitHub, then retry this operation.",
    });
  }
  return new GitWorkflowPhaseError({
    code: `${phase.toUpperCase()}_FAILED`,
    message: redactGitDiagnostic(safeErrorMessage(error, `The ${phase.replaceAll("_", " ")} phase failed.`)),
    recoveryAction: "Fix the reported issue, then retry this operation. Completed phases will not run again.",
  });
}

function operationResponse(operation: Doc<"gitOperations">) {
  return {
    operationId: operation.operationId,
    action: operation.requestedAction,
    status: operation.status,
    currentPhase: operation.currentPhase,
    phases: operation.phaseResults,
    branch: operation.branch,
    commitSha: operation.commitSha,
    commitMessage: operation.commitMessage,
    pushResult: operation.pushResult,
    url: operation.pullRequestUrl,
    number: operation.pullRequestNumber,
    failure: operation.failure,
  };
}

function failedOperationResponse(
  operationId: string,
  error: GitWorkflowPhaseError,
  operation?: Doc<"gitOperations"> | null,
) {
  return Response.json({
    operationId,
    status: "failed",
    error: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      recoveryAction: error.recoveryAction,
      diagnostics: error.diagnostics,
    },
    operation: operation ? operationResponse(operation) : undefined,
  }, { status: error.code === "NO_CHANGES" || error.code === "UNCOMMITTED_CHANGES" ? 409 : 500 });
}

export function gitConflictResponse(error: ThreadGitMutationConflictError) {
  return flatErrorResponse(new ApiError({ status: 409, code: "GIT_OPERATION_CONFLICT", message: error.message }));
}

/**
 * Where the thread pushes and pulls: an imported pull request's head branch,
 * or the project's repository. Tokens are minted for `repository`.
 */
function threadRemote(project: Doc<"projects">, thread: Doc<"threads">) {
  return {
    repository: thread.githubPullRequestHeadRepository ?? `${project.repoOwner}/${project.repoName}`,
    target: thread.githubPullRequestHeadCloneUrl && thread.githubPullRequestHeadBranch
      ? { remoteUrl: thread.githubPullRequestHeadCloneUrl, remoteBranch: thread.githubPullRequestHeadBranch }
      : undefined,
  };
}

interface GitAccess {
  readonly author: { readonly name: string; readonly email: string };
  readonly token?: Redacted.Redacted<string>;
  readonly repositoryToken?: Redacted.Redacted<string>;
  readonly pushToken?: Redacted.Redacted<string>;
}

/** Commit author and GitHub credentials. Pushing requires a GitHub identity with write access. */
const resolveGitAccess = Effect.fn("resolveGitAccess")(function* (
  project: Doc<"projects">,
  thread: Doc<"threads">,
  action: GitWorkflowAction,
) {
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const email = auth.user.email?.trim();
  if (!email) return yield* new GitWorkflowError({ message: "Could not determine your commit author email." });
  const workosAuthor = {
    name: [auth.user.firstName, auth.user.lastName].filter(Boolean).join(" ").trim() || email,
    email,
  };
  if (action === "commit") return { author: workosAuthor } satisfies GitAccess;

  const github = yield* GithubApi;
  const app = yield* GithubApp;
  // create_pr's push phase only confirms the branch is already on GitHub.
  const pushes = action !== "create_pr" && phasesForGitWorkflowAction(action).includes("push");
  const token = yield* GithubAccount.use((account) => account.oauthToken(auth.user.id, auth.organizationId));
  const remote = threadRemote(project, thread);
  let author: GitAccess["author"];
  if (pushes) {
    const identity = yield* github.userIdentity(auth.user, token);
    const [owner, repo, ...extra] = remote.repository.split("/");
    if (!owner || !repo || extra.length > 0) {
      return yield* new GithubConnectionError({ message: "Invalid GitHub push repository." });
    }
    yield* github.requireWriteAccess(token, owner, repo, identity.username);
    author = identity;
  } else {
    author = yield* github.userIdentity(auth.user, token).pipe(
      Effect.catchTag("GithubConnectionError", () => Effect.succeed(workosAuthor)),
    );
  }
  const repositoryToken = yield* app.repositoryTokenForFullName(`${project.repoOwner}/${project.repoName}`);
  return {
    author,
    token,
    repositoryToken,
    pushToken: thread.githubPullRequestHeadRepository
      ? yield* app.repositoryTokenForFullName(thread.githubPullRequestHeadRepository)
      : repositoryToken,
  } satisfies GitAccess;
});

/**
 * Starts or resumes a thread's commit, push, and pull request workflow. The
 * operation's lease, which `beginGitOperation` takes, is released when the
 * workflow fails; completing the operation releases it otherwise. Every
 * outcome after the operation starts, a failure included, is a Response.
 */
export const runThreadGitWorkflow = Effect.fn("runThreadGitWorkflow")(function* (options: {
  request: Request;
  project: Doc<"projects">;
  thread: Doc<"threads">;
  sandbox: ReadySandbox;
  input: GitWorkflowRequest;
}) {
  const { project, thread, input } = options;
  const { projectId } = project;
  const { threadId } = thread;
  const convex = yield* ConvexServer;

  const begin = yield* convex.mutation(api.threads.beginGitOperation, {
    threadId,
    projectId,
    operationId: input.operationId,
    action: input.action,
    commitMessage: input.commitMessage,
  }).pipe(orApiError({ status: 500, code: "GIT_OPERATION_FAILED", message: "Could not start the Git operation." }));
  if (!begin.acquired) {
    return begin.reason !== "conflict" && begin.operation
      ? Response.json(operationResponse(begin.operation), { status: begin.reason === "running" ? 202 : 200 })
      : gitConflictResponse(new ThreadGitMutationConflictError({ activeAction: begin.activeAction }));
  }
  const operation = begin.operation;
  if (!operation) {
    return flatErrorResponse(
      new ApiError({ status: 500, code: "GIT_OPERATION_FAILED", message: "Could not create the Git operation checkpoint." }),
    );
  }
  const { operationId } = operation;

  /** Records a failure before the first phase ran, then fails with `GitWorkflowNotStarted`. */
  const failBeforeExecution = (phase: GitWorkflowPhase) => (error: unknown) => Effect.gen(function* () {
    const phaseError = toPhaseError(error, phase);
    const now = yield* Clock.currentTimeMillis;
    yield* convex.mutation(api.threads.failGitOperation, {
      threadId,
      operationId,
      ...failedGitWorkflowPhase(phaseError, phase, now, now),
    }).pipe(Effect.catch((failError) => Effect.logError("Could not record the Git operation failure", failError)));
    return yield* new GitWorkflowNotStarted({ failure: phaseError });
  });

  const workflow = Effect.gen(function* () {
    yield* Effect.addFinalizer((exit) => Exit.isSuccess(exit)
      ? Effect.void
      : convex.mutation(api.threads.releaseGitOperationLease, { threadId, operationId }).pipe(
          // The thread then stays locked until the lease expires.
          Effect.catch((error) => Effect.logError("Could not release the Git operation lease", error)),
        ));

    const access = yield* resolveGitAccess(project, thread, input.action).pipe(Effect.catch(failBeforeExecution("validate")));
    const { workspace, repo } = yield* Effect.gen(function* () {
      const workspace = yield* resolveThreadWorkspace(projectId, thread);
      const repo = yield* openSandboxRepo({ ...options.sandbox, path: workspace.worktreePath });
      return { workspace, repo };
    }).pipe(Effect.catch(failBeforeExecution("branch")));

    const expectedBranch = workspace.featureBranch;
    const baseBranch = workspace.baseBranch;
    const fallbackTitle = thread.title && thread.title !== DEFAULT_THREAD_TITLE ? thread.title : "Update project changes";
    const phases = phasesForGitWorkflowAction(input.action);
    const metadataContext = { request: options.request, projectId, threadId };
    const github = yield* GithubApi;

    const handlers: GitWorkflowPhaseHandlers<unknown, HttpServerRequest.HttpServerRequest | MetadataServices> = {
      branch: Effect.fnUntraced(function* () {
        const inspected = yield* inspectRepo(repo);
        if (!inspected.branch || inspected.branch !== expectedBranch) {
          return yield* new GitWorkflowPhaseError({
            code: "BRANCH_MISMATCH",
            message: `Expected thread branch ${expectedBranch}, found ${inspected.branch || "detached HEAD"}.`,
            retryable: false,
            recoveryAction: "Restore the thread workspace to its assigned branch.",
          });
        }
        if (phases.includes("pull_request") && workspace.workspaceMode === "checkout" && inspected.branch === baseBranch) {
          if (!access.repositoryToken) {
            return yield* new GithubConnectionError({ message: "GitHub credentials are required to create a feature branch." });
          }
          let commitMessage = operation.commitMessage;
          let preferredBranch: string;
          if (inspected.hasChanges) {
            const prepared = yield* prepareCommit(repo);
            const generated = yield* generateCommitAndBranchName({ ...metadataContext, ...prepared, fallbackTitle });
            commitMessage ??= generated.commitMessage;
            preferredBranch = generated.branchName;
          } else {
            preferredBranch = yield* generateBranchName({ ...metadataContext, message: fallbackTitle });
          }
          const created = yield* createFeatureBranch(repo, {
            baseBranch,
            preferredBranch,
            githubToken: access.repositoryToken,
          });
          return { branch: created.branch, baseBranch, commitMessage, summary: `Created branch ${created.branch}` };
        }
        return { branch: inspected.branch, baseBranch, summary: `Using branch ${inspected.branch}` };
      }),
      validate: Effect.fnUntraced(function* (checkpoint) {
        const inspected = yield* inspectRepo(repo);
        if (inspected.branch !== (checkpoint.branch ?? expectedBranch)) {
          return yield* new GitWorkflowPhaseError({ code: "BRANCH_CHANGED", message: "The thread branch changed during the operation." });
        }
        let diagnostics: string | undefined;
        let commitMessage = checkpoint.commitMessage ?? operation.commitMessage;
        if (phases.includes("commit")) {
          if (!inspected.hasChanges) return yield* new SandboxNoChangesError({ message: "There are no workspace changes to commit." });
          const prepared = yield* prepareCommit(repo);
          diagnostics = (yield* validateStagedChanges(repo)).diagnostics;
          commitMessage ??= yield* generateCommitMessage({ ...metadataContext, ...prepared });
        } else if (inspected.hasChanges) {
          return yield* new GitWorkflowPhaseError({
            code: "UNCOMMITTED_CHANGES",
            message: "This action requires a clean workspace.",
            retryable: false,
            recoveryAction: "Choose a commit-inclusive action or commit/stash the workspace changes.",
          });
        }
        return { commitMessage, diagnostics, summary: "Validation and Git checks passed" };
      }),
      commit: Effect.fnUntraced(function* (checkpoint) {
        const inspected = yield* inspectRepo(repo);
        const branch = checkpoint.branch ?? expectedBranch;
        const commitMessage = checkpoint.commitMessage ?? operation.commitMessage ?? fallbackTitle;
        let commitSha = inspected.commitSha;
        let diagnostics: string | undefined;
        let status: "succeeded" | "skipped" = "skipped";
        if (inspected.hasChanges) {
          const result = yield* commitStagedChanges(repo, {
            commitMessage,
            authorName: access.author.name,
            authorEmail: access.author.email,
          });
          commitSha = result.commitSha;
          diagnostics = result.diagnostics;
          status = "succeeded";
        }
        yield* convex.mutation(api.threads.markChangesCommitted, { threadId, status: "committed", branch, commitSha, commitMessage });
        return {
          status,
          branch,
          commitSha,
          commitMessage,
          diagnostics,
          summary: status === "skipped" ? `Reused commit ${commitSha.slice(0, 7)}` : `Committed files as ${commitSha.slice(0, 7)}`,
        };
      }),
      push: Effect.fnUntraced(function* (checkpoint) {
        if (!access.pushToken) return yield* new GithubConnectionError({ message: "GitHub credentials are required to push changes." });
        const { target } = threadRemote(project, thread);
        const pushResult = yield* pushBranchIfNeeded(repo, {
          githubToken: access.pushToken,
          target: target && {
            ...target,
            canPush: Boolean(thread.githubPullRequestHeadCanPush),
            isFork: Boolean(thread.githubPullRequestIsFork),
          },
        });
        yield* convex.mutation(api.threads.markChangesCommitted, {
          threadId,
          status: "pushed",
          branch: checkpoint.branch ?? expectedBranch,
          commitSha: pushResult.commitSha,
          commitMessage: checkpoint.commitMessage ?? operation.commitMessage ?? thread.commitMessage ?? "Push thread branch",
        });
        return {
          status: pushResult.alreadyPushed ? "skipped" : "succeeded",
          commitSha: pushResult.commitSha,
          pushResult,
          summary: pushResult.alreadyPushed
            ? `Commit ${pushResult.commitSha.slice(0, 7)} was already on GitHub`
            : `Pushed ${pushResult.commitSha.slice(0, 7)} to GitHub`,
        };
      }),
      pull_request: Effect.fnUntraced(function* (checkpoint) {
        const { token, repositoryToken } = access;
        if (!token || !repositoryToken) {
          return yield* new GithubConnectionError({ message: "GitHub credentials are required to create a pull request." });
        }
        const prBaseBranch = checkpoint.baseBranch ?? baseBranch;
        const context = yield* readPullRequestContext(repo, { baseBranch: prBaseBranch, githubToken: repositoryToken });
        if (context.commitsAhead < 1) {
          return yield* new GitWorkflowPhaseError({
            code: "NO_BRANCH_COMMITS",
            message: `The thread branch does not differ from ${prBaseBranch}.`,
            retryable: false,
            recoveryAction: "Commit a change to the thread branch before creating a pull request.",
          });
        }
        const head = resolveGithubPullRequestHead({
          baseOwner: project.repoOwner,
          localBranch: checkpoint.branch ?? expectedBranch,
          importedHeadBranch: thread.githubPullRequestHeadBranch,
          importedHeadRepository: thread.githubPullRequestHeadRepository,
        });
        yield* convex.mutation(api.threads.markPullRequestCreating, { threadId, branch: head.branch });
        const findOpenPullRequest = github.pullRequestForBranch(
          token,
          project.repoOwner,
          project.repoName,
          head.branch,
          { base: prBaseBranch, state: "open", headOwner: head.owner },
        );
        let pull: { number: number; htmlUrl: string } | undefined = thread.pullRequestNumber && thread.pullRequestUrl
          ? { number: thread.pullRequestNumber, htmlUrl: thread.pullRequestUrl }
          : yield* findOpenPullRequest;
        let status: "succeeded" | "skipped" = "skipped";
        if (!pull) {
          const content = operation.pullRequestTitle && operation.pullRequestBody
            ? { title: operation.pullRequestTitle, body: operation.pullRequestBody }
            : yield* generatePullRequestContent({
                ...metadataContext,
                baseBranch: prBaseBranch,
                headBranch: head.reference,
                commitSummary: context.commitSummary,
                diffSummary: context.diffSummary,
                diffPatch: context.diffPatch,
                template: context.template,
              });
          const created = yield* Effect.result(github.createPullRequest(token, project.repoOwner, project.repoName, {
            title: operation.pullRequestTitle ?? content.title,
            head: head.reference,
            base: prBaseBranch,
            body: operation.pullRequestBody ?? content.body,
            draft: operation.pullRequestDraft ?? false,
          }));
          if (created._tag === "Success") {
            pull = created.success;
            status = "succeeded";
          } else {
            // A request that failed in flight may still have opened the pull request.
            pull = yield* findOpenPullRequest;
            if (!pull) return yield* created.failure;
          }
        }
        yield* convex.mutation(api.threads.markPullRequestCreated, { threadId, branch: head.branch, url: pull.htmlUrl, number: pull.number });
        return {
          status,
          pullRequestNumber: pull.number,
          pullRequestUrl: pull.htmlUrl,
          summary: status === "skipped" ? `Found existing pull request #${pull.number}` : `Created pull request #${pull.number}`,
        };
      }),
    };

    yield* executeResumableGitWorkflow({
      action: operation.requestedAction,
      phaseResults: operation.phaseResults,
      checkpoint: operation,
      handlers,
      toPhaseError,
      journal: {
        phaseStarted: (phase) => convex.mutation(api.threads.startGitOperationPhase, { threadId, operationId, phase }),
        phaseCompleted: (result, checkpoint) =>
          convex.mutation(api.threads.completeGitOperationPhase, { threadId, operationId, result, ...checkpoint }),
        phaseFailed: (result, failure) => Effect.gen(function* () {
          yield* convex.mutation(api.threads.failGitOperation, { threadId, operationId, result, failure });
          if (failure.phase === "pull_request") {
            yield* convex.mutation(api.threads.markPullRequestFailed, { threadId, error: failure.message }).pipe(
              Effect.catch((error) => Effect.logError("Could not record the pull request failure", error)),
            );
          }
        }),
      },
    });
    yield* convex.mutation(api.threads.completeGitOperation, { threadId, operationId });
    const completed = yield* convex.query(api.threads.getGitOperation, { threadId, operationId });
    if (!completed) return yield* new GitWorkflowError({ message: "The completed Git operation could not be loaded." });
    return Response.json(operationResponse(completed));
  });

  return yield* Effect.scoped(workflow).pipe(
    Effect.catchTag("GitWorkflowNotStarted", (error) => Effect.succeed(failedOperationResponse(operationId, error.failure))),
    Effect.catch((error) => Effect.gen(function* () {
      const latest = yield* convex.query(api.threads.getGitOperation, { threadId, operationId }).pipe(
        Effect.orElseSucceed(() => null),
      );
      return failedOperationResponse(operationId, toPhaseError(error, operation.currentPhase ?? "branch"), latest);
    })),
  );
});

/** Fast-forwards the thread branch from its remote while holding the thread's Git lock. */
export const pullThreadBranch = Effect.fn("pullThreadBranch")(function* (options: {
  project: Doc<"projects">;
  thread: Doc<"threads">;
  sandbox: ReadySandbox;
}) {
  const { project, thread } = options;
  yield* threadGitLock(thread.threadId, "pull");
  const [workspace] = yield* Effect.all([
    resolveThreadWorkspace(project.projectId, thread),
    currentUserGithubToken,
  ], { concurrency: "unbounded" });
  const remote = threadRemote(project, thread);
  const githubToken = yield* GithubApp.use((app) => app.repositoryTokenForFullName(remote.repository));
  const repo = yield* openSandboxRepo({ ...options.sandbox, path: workspace.worktreePath });
  const result = yield* pullBranch(repo, { branch: workspace.featureBranch, githubToken, target: remote.target });
  yield* ConvexServer.use((convex) => convex.mutation(api.threads.invalidateGitStatus, { threadId: thread.threadId, reason: "pull_rebase" }));
  return result;
}, Effect.scoped);
