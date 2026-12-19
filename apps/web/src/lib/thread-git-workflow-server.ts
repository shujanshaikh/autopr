import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { ProjectRecord } from "@autopr/backend/convex/lib/projectListRow";
import {
  phasesForGitWorkflowAction,
  type GitWorkflowAction,
  type GitWorkflowPhase,
} from "@autopr/backend/convex/lib/gitWorkflow";
import { resolveGithubPullRequestHead } from "@autopr/backend/convex/lib/githubPullRequest";
import { withScreenshotsSection } from "@autopr/backend/convex/lib/screenshotArtifacts";
import { DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { Clock, Duration, Effect, Exit, Redacted, Schema } from "effect";
import type { HttpServerRequest } from "effect/http";

import {
  ApiError,
  flatErrorResponse,
  orApiError,
  type ReadySandbox,
  resolveThreadWorkspace,
} from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import {
  generateCommitMessage,
  generatePullRequestContent,
} from "#/lib/generated-git-metadata";
import { userGitConventions } from "#/lib/git-conventions-server";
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

const SCREENSHOT_UPLOAD_TIMEOUT = Duration.seconds(30);

type MetadataServices = Effect.Services<ReturnType<typeof generatePullRequestContent>>;

export type GitWorkflowRequest = {
  operationId: string;
  action: GitWorkflowAction;
  commitMessage?: string;
  pullRequestDraft?: boolean;
  requireIdle?: boolean;
};

class GitWorkflowError extends Schema.TaggedError<GitWorkflowError>()("GitWorkflowError", {
  message: Schema.String,
}) {}

class GitWorkflowNotStarted extends Schema.TaggedError<GitWorkflowNotStarted>()("GitWorkflowNotStarted", {
  failure: GitWorkflowPhaseError,
}) {}

function toPhaseError(error: unknown, phase: GitWorkflowPhase) {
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
      message: safeErrorMessage(error),
      recoveryAction: "Reconnect GitHub, then retry this operation.",
    });
  }
  return new GitWorkflowPhaseError({
    code: `${phase.toUpperCase()}_FAILED`,
    message: safeErrorMessage(error, `The ${phase.replaceAll("_", " ")} phase failed.`),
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

function threadRemote(project: ProjectRecord, thread: Doc<"threads">) {
  const imported = thread.pullRequest?.imported;
  return {
    repository: imported?.headRepository ?? `${project.repoOwner}/${project.repoName}`,
    target: imported && {
      remoteUrl: imported.headCloneUrl,
      remoteBranch: imported.headBranch,
      canPush: imported.headCanPush,
      isFork: imported.isFork,
    },
  };
}

interface GitAccess {
  readonly author: { readonly name: string; readonly email: string };
  readonly token?: Redacted.Redacted<string>;
  readonly repositoryToken?: Redacted.Redacted<string>;
  readonly pushToken?: Redacted.Redacted<string>;
}

const resolveGitAccess = Effect.fn("resolveGitAccess")(function* (
  project: ProjectRecord,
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
  const pushes = action !== "create_pr" && phasesForGitWorkflowAction(action).includes("push");
  const token = yield* GithubAccount.use((account) => account.oauthToken(auth.user.id));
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
    pushToken: thread.pullRequest?.imported
      ? yield* app.repositoryTokenForFullName(thread.pullRequest.imported.headRepository)
      : repositoryToken,
  } satisfies GitAccess;
});

export const runThreadGitWorkflow = Effect.fn("runThreadGitWorkflow")(function* (options: {
  request: Request;
  project: ProjectRecord;
  thread: Doc<"threads">;
  sandbox: ReadySandbox;
  input: GitWorkflowRequest;
}) {
  const { project, thread, input } = options;
  const { projectId } = project;
  const { threadId } = thread;
  const convex = yield* ConvexServer;

  const acquire = convex.mutation(api.threads.beginGitOperation, {
    threadId,
    projectId,
    operationId: input.operationId,
    action: input.action,
    commitMessage: input.commitMessage,
    pullRequestDraft: input.pullRequestDraft,
    requireIdle: input.requireIdle,
  }).pipe(orApiError({ status: 500, code: "GIT_OPERATION_FAILED", message: "Could not start the Git operation." }));

  const workflow = Effect.fnUntraced(function* (operation: Doc<"gitOperations">) {
    const { operationId } = operation;
    const owner = { threadId, operationId, attempt: operation.attempt };

    const failBeforeExecution = (phase: GitWorkflowPhase) => (error: unknown) => Effect.gen(function* () {
      const phaseError = toPhaseError(error, phase);
      const now = yield* Clock.currentTimeMillis;
      yield* convex.mutation(api.threads.failGitOperation, {
        ...owner,
        ...failedGitWorkflowPhase(phaseError, phase, now, now),
      }).pipe(Effect.catch((failError) => Effect.logError("Could not record the Git operation failure", failError)));
      return yield* new GitWorkflowNotStarted({ failure: phaseError });
    });

    const access = yield* resolveGitAccess(project, thread, input.action).pipe(Effect.catch(failBeforeExecution("validate")));
    const { workspace, repo } = yield* Effect.gen(function* () {
      const workspace = yield* resolveThreadWorkspace(thread);
      const repo = yield* openSandboxRepo({ ...options.sandbox, path: workspace.worktreePath });
      return { workspace, repo };
    }).pipe(Effect.catch(failBeforeExecution("branch")));

    const expectedBranch = workspace.featureBranch;
    const baseBranch = workspace.baseBranch;
    const fallbackTitle = thread.title && thread.title !== DEFAULT_THREAD_TITLE ? thread.title : "Update project changes";
    const phases = phasesForGitWorkflowAction(input.action);
    const metadataContext = { projectId, threadId };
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
          commitMessage ??= yield* generateCommitMessage({ ...metadataContext, ...prepared, conventions: yield* userGitConventions });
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
        yield* convex.mutation(api.threads.markChangesCommitted, { threadId, status: "committed", branch, commitSha });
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
          target,
        });
        yield* convex.mutation(api.threads.markChangesCommitted, {
          threadId,
          status: "pushed",
          branch: checkpoint.branch ?? expectedBranch,
          commitSha: pushResult.commitSha,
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
          importedHeadBranch: thread.pullRequest?.imported?.headBranch,
          importedHeadRepository: thread.pullRequest?.imported?.headRepository,
        });
        const findOpenPullRequest = github.pullRequestForBranch(
          token,
          project.repoOwner,
          project.repoName,
          head.branch,
          { base: prBaseBranch, state: "open", headOwner: head.owner },
        );
        let pull: { number: number; htmlUrl: string } | undefined = thread.pullRequest
          ? { number: thread.pullRequest.number, htmlUrl: thread.pullRequest.url }
          : yield* findOpenPullRequest;
        let status: "succeeded" | "skipped" = "skipped";
        if (!pull) {
          const content = operation.pullRequestTitle && operation.pullRequestBody
            ? { title: operation.pullRequestTitle, body: operation.pullRequestBody }
            : yield* generatePullRequestContent({
                ...metadataContext,
                conventions: yield* userGitConventions,
                baseBranch: prBaseBranch,
                headBranch: head.reference,
                commitSummary: context.commitSummary,
                diffSummary: context.diffSummary,
                diffPatch: context.diffPatch,
                template: context.template,
                baseSubjects: context.baseSubjects,
              });
          const screenshots = yield* convex.action(api.recordingArtifactActions.uploadScreenshots, { projectId, threadId }).pipe(
            Effect.timeout(SCREENSHOT_UPLOAD_TIMEOUT),
            Effect.catch((error) =>
              Effect.logWarning("Could not attach screenshots to the pull request", error).pipe(Effect.as([]))),
          );
          const created = yield* Effect.result(github.createPullRequest(token, project.repoOwner, project.repoName, {
            title: operation.pullRequestTitle ?? content.title,
            head: head.reference,
            base: prBaseBranch,
            body: withScreenshotsSection(operation.pullRequestBody ?? content.body, screenshots),
            draft: operation.pullRequestDraft ?? false,
          }));
          if (created._tag === "Success") {
            pull = created.success;
            status = "succeeded";
          } else {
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
        phaseStarted: (phase) => convex.mutation(api.threads.startGitOperationPhase, { ...owner, phase }),
        phaseCompleted: (result, checkpoint) =>
          convex.mutation(api.threads.completeGitOperationPhase, { ...owner, result, ...checkpoint }),
        phaseFailed: (result, failure) => convex.mutation(api.threads.failGitOperation, { ...owner, result, failure }),
      },
    });
    yield* convex.mutation(api.threads.completeGitOperation, owner);
    const completed = yield* convex.query(api.threads.getGitOperation, { threadId, operationId });
    if (!completed) return yield* new GitWorkflowError({ message: "The completed Git operation could not be loaded." });
    return Response.json(operationResponse(completed));
  });

  const run = Effect.gen(function* () {
    const begin = yield* Effect.acquireRelease(acquire, (result, exit) => {
      if (!result.acquired || !result.operation || Exit.isSuccess(exit)) return Effect.void;
      const { operationId, attempt } = result.operation;
      return convex.mutation(api.threads.releaseGitOperationLease, { threadId, operationId, attempt }).pipe(
        Effect.catch((error) => Effect.logError("Could not release the Git operation lease", error)),
      );
    });
    if (!begin.acquired && begin.reason === "busy") {
      return flatErrorResponse(new ApiError({
        status: 409,
        code: "AGENT_RUN_ACTIVE",
        message: "The thread or one of its side threads is working. Wait for it to finish before shipping its work.",
      }));
    }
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
    return yield* workflow(operation).pipe(Effect.mapError((error) => ({ error, operation })));
  });

  return yield* Effect.scoped(run).pipe(
    Effect.catch((failure) => Effect.gen(function* () {
      if (failure instanceof ApiError) return yield* failure;
      const { error, operation } = failure;
      const { operationId } = operation;
      if (error instanceof GitWorkflowNotStarted) return failedOperationResponse(operationId, error.failure);
      const latest = yield* convex.query(api.threads.getGitOperation, { threadId, operationId }).pipe(
        Effect.orElseSucceed(() => null),
      );
      return failedOperationResponse(operationId, toPhaseError(error, operation.currentPhase ?? "branch"), latest);
    })),
  );
});

export const pullThreadBranch = Effect.fn("pullThreadBranch")(function* (options: {
  project: ProjectRecord;
  thread: Doc<"threads">;
  sandbox: ReadySandbox;
}) {
  const { project, thread } = options;
  yield* threadGitLock(thread.threadId, "pull");
  const [workspace] = yield* Effect.all([
    resolveThreadWorkspace(thread),
    currentUserGithubToken,
  ], { concurrency: "unbounded" });
  const remote = threadRemote(project, thread);
  const githubToken = yield* GithubApp.use((app) => app.repositoryTokenForFullName(remote.repository));
  const repo = yield* openSandboxRepo({ ...options.sandbox, path: workspace.worktreePath });
  const result = yield* pullBranch(repo, { branch: workspace.featureBranch, githubToken, target: remote.target });
  yield* ConvexServer.use((convex) => convex.mutation(api.threads.invalidateGitStatus, { threadId: thread.threadId, reason: "pull_rebase" }));
  return result;
}, Effect.scoped);
