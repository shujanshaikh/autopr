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

import {
  ApiError,
  nestedErrorResponse,
  resolveThreadWorkspace,
  toApiError,
  type readySandbox,
  type ThreadDoc,
  type ThreadProject,
} from "#/lib/api-route-server";
import { convexMutation, convexQuery } from "#/lib/convex-server";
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
import { createGithubPullRequest, fetchGithubPullRequestForBranch } from "#/lib/github-api";
import {
  getGithubOAuthToken,
  getGithubRepositoryTokenForFullName,
  getGithubUserIdentity,
  GithubConnectionError,
  requireGithubRepositoryWriteAccess,
  requireWorkOSAuth,
  safeErrorMessage,
  UnauthorizedError,
} from "#/lib/github-oauth-server";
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
import { ThreadGitMutationConflictError, withThreadGitMutation } from "#/lib/thread-git-mutation-server";

export type GitWorkflowRequest = {
  operationId: string;
  action: GitWorkflowAction;
  commitMessage?: string;
  title?: string;
  body?: string;
  draft?: boolean;
};

type ReadySandbox = ReturnType<typeof readySandbox>;

/** The single mapping from a failure in `phase` to what the operation records and returns. */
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
  if (error instanceof UnauthorizedError) {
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
  return nestedErrorResponse(new ApiError(409, "GIT_OPERATION_CONFLICT", error.message));
}

/**
 * Where the thread pushes and pulls: an imported pull request's head branch,
 * or the project's repository. Tokens are minted for `repository`.
 */
function threadRemote(project: ThreadProject, thread: ThreadDoc) {
  return {
    repository: thread.githubPullRequestHeadRepository ?? `${project.repoOwner}/${project.repoName}`,
    target: thread.githubPullRequestHeadCloneUrl && thread.githubPullRequestHeadBranch
      ? { remoteUrl: thread.githubPullRequestHeadCloneUrl, remoteBranch: thread.githubPullRequestHeadBranch }
      : undefined,
  };
}

/** Commit author and GitHub credentials. Pushing requires a GitHub identity with write access. */
async function resolveGitAccess(project: ThreadProject, thread: ThreadDoc, action: GitWorkflowAction) {
  const authState = await requireWorkOSAuth();
  const email = authState.user.email?.trim();
  if (!email) throw new Error("Could not determine your commit author email.");
  const workosAuthor = {
    name: [authState.user.firstName, authState.user.lastName].filter(Boolean).join(" ").trim() || email,
    email,
  };
  if (action === "commit") return { author: workosAuthor };

  // create_pr's push phase only confirms the branch is already on GitHub.
  const pushes = action !== "create_pr" && phasesForGitWorkflowAction(action).includes("push");
  const token = await getGithubOAuthToken(authState.user.id, authState.organizationId);
  const remote = threadRemote(project, thread);
  let author: { name: string; email: string } = workosAuthor;
  if (pushes) {
    const githubIdentity = await getGithubUserIdentity(authState.user, token);
    const [owner, repo, ...extra] = remote.repository.split("/");
    if (!owner || !repo || extra.length > 0) {
      throw new GithubConnectionError("Invalid GitHub push repository.");
    }
    await requireGithubRepositoryWriteAccess(token, owner, repo, githubIdentity.username);
    author = githubIdentity;
  } else {
    author = await getGithubUserIdentity(authState.user, token).catch((error: unknown) => {
      if (error instanceof GithubConnectionError) return workosAuthor;
      throw error;
    });
  }
  const repositoryToken = await getGithubRepositoryTokenForFullName(`${project.repoOwner}/${project.repoName}`);
  return {
    author,
    token,
    repositoryToken,
    pushToken: thread.githubPullRequestHeadRepository
      ? await getGithubRepositoryTokenForFullName(thread.githubPullRequestHeadRepository)
      : repositoryToken,
  };
}

/**
 * Starts or resumes a thread's commit, push, and pull request workflow. Every
 * outcome, including a lock conflict, is a Response.
 */
export async function runThreadGitWorkflow(options: {
  request: Request;
  project: ThreadProject;
  thread: ThreadDoc;
  sandbox: ReadySandbox;
  input: GitWorkflowRequest;
}): Promise<Response> {
  const { project, thread, input } = options;
  const { projectId } = project;
  const { threadId } = thread;

  let begin: Awaited<ReturnType<typeof beginOperation>>;
  try {
    begin = await beginOperation(threadId, projectId, input);
  } catch (error) {
    return nestedErrorResponse(toApiError(error, {
      status: 500,
      code: "GIT_OPERATION_FAILED",
      message: "Could not start the Git operation.",
    }));
  }
  if (!begin.acquired) {
    return begin.reason !== "conflict" && begin.operation
      ? Response.json(operationResponse(begin.operation), { status: begin.reason === "running" ? 202 : 200 })
      : gitConflictResponse(new ThreadGitMutationConflictError(begin.activeAction));
  }
  const operation = begin.operation;
  if (!operation) {
    return nestedErrorResponse(
      new ApiError(500, "GIT_OPERATION_FAILED", "Could not create the Git operation checkpoint."),
    );
  }

  const releaseOperationLease = () => convexMutation(api.threads.releaseGitOperationLease, {
    threadId,
    operationId: operation.operationId,
  }).catch((error: unknown) => {
    // The thread then stays locked until the lease expires.
    console.error("Could not release the Git operation lease", error);
  });

  const failBeforeExecution = async (error: unknown, phase: GitWorkflowPhase) => {
    const phaseError = toPhaseError(error, phase);
    await convexMutation(api.threads.failGitOperation, {
      threadId,
      operationId: operation.operationId,
      ...failedGitWorkflowPhase(phaseError, phase, Date.now()),
    }).catch((failError: unknown) => {
      console.error("Could not record the Git operation failure", failError);
    });
    await releaseOperationLease();
    return failedOperationResponse(operation.operationId, phaseError);
  };

  let access: Awaited<ReturnType<typeof resolveGitAccess>>;
  try {
    access = await resolveGitAccess(project, thread, input.action);
  } catch (error) {
    return failBeforeExecution(error, "validate");
  }

  let workspace: Awaited<ReturnType<typeof resolveThreadWorkspace>>;
  let repo: Awaited<ReturnType<typeof openSandboxRepo>>;
  try {
    workspace = await resolveThreadWorkspace(projectId, thread);
    repo = await openSandboxRepo({ ...options.sandbox, path: workspace.worktreePath });
  } catch (error) {
    return failBeforeExecution(error, "branch");
  }
  const expectedBranch = workspace.featureBranch;
  const baseBranch = workspace.baseBranch;
  const fallbackTitle = thread.title && thread.title !== DEFAULT_THREAD_TITLE ? thread.title : "Update project changes";
  const phases = phasesForGitWorkflowAction(input.action);
  const metadataContext = { request: options.request, projectId, threadId };

  const handlers: GitWorkflowPhaseHandlers = {
    branch: async () => {
      const inspected = await inspectRepo(repo);
      if (!inspected.branch || inspected.branch !== expectedBranch) {
        throw new GitWorkflowPhaseError({
          code: "BRANCH_MISMATCH",
          message: `Expected thread branch ${expectedBranch}, found ${inspected.branch || "detached HEAD"}.`,
          retryable: false,
          recoveryAction: "Restore the thread workspace to its assigned branch.",
        });
      }
      if (
        phases.includes("pull_request") &&
        workspace.workspaceMode === "checkout" &&
        inspected.branch === baseBranch
      ) {
        if (!access.repositoryToken) throw new GithubConnectionError("GitHub credentials are required to create a feature branch.");
        let commitMessage = operation.commitMessage;
        let preferredBranch: string;
        if (inspected.hasChanges) {
          const prepared = await prepareCommit(repo);
          const generated = await generateCommitAndBranchName({ ...metadataContext, ...prepared, fallbackTitle });
          commitMessage ??= generated.commitMessage;
          preferredBranch = generated.branchName;
        } else {
          preferredBranch = await generateBranchName({ ...metadataContext, message: fallbackTitle });
        }
        const created = await createFeatureBranch(repo, {
          baseBranch,
          preferredBranch,
          githubToken: access.repositoryToken,
        });
        return {
          branch: created.branch,
          baseBranch,
          commitMessage,
          summary: `Created branch ${created.branch}`,
        };
      }
      return { branch: inspected.branch, baseBranch, summary: `Using branch ${inspected.branch}` };
    },
    validate: async (checkpoint) => {
      const inspected = await inspectRepo(repo);
      if (inspected.branch !== (checkpoint.branch ?? expectedBranch)) {
        throw new GitWorkflowPhaseError({ code: "BRANCH_CHANGED", message: "The thread branch changed during the operation." });
      }
      let diagnostics: string | undefined;
      let commitMessage = checkpoint.commitMessage ?? operation.commitMessage;
      if (phases.includes("commit")) {
        if (!inspected.hasChanges) throw new SandboxNoChangesError("There are no workspace changes to commit.");
        const prepared = await prepareCommit(repo);
        diagnostics = (await validateStagedChanges(repo)).diagnostics;
        commitMessage ??= await generateCommitMessage({ ...metadataContext, ...prepared });
      } else if (inspected.hasChanges) {
        throw new GitWorkflowPhaseError({
          code: "UNCOMMITTED_CHANGES",
          message: "This action requires a clean workspace.",
          retryable: false,
          recoveryAction: "Choose a commit-inclusive action or commit/stash the workspace changes.",
        });
      }
      return { commitMessage, diagnostics, summary: "Validation and Git checks passed" };
    },
    commit: async (checkpoint) => {
      const inspected = await inspectRepo(repo);
      const branch = checkpoint.branch ?? expectedBranch;
      const commitMessage = checkpoint.commitMessage ?? operation.commitMessage ?? fallbackTitle;
      let commitSha = inspected.commitSha;
      let diagnostics: string | undefined;
      let status: "succeeded" | "skipped" = "skipped";
      if (inspected.hasChanges) {
        const result = await commitStagedChanges(repo, {
          commitMessage,
          authorName: access.author.name,
          authorEmail: access.author.email,
        });
        commitSha = result.commitSha;
        diagnostics = result.diagnostics;
        status = "succeeded";
      }
      await convexMutation(api.threads.markChangesCommitted, {
        threadId,
        status: "committed",
        branch,
        commitSha,
        commitMessage,
      });
      return {
        status,
        branch,
        commitSha,
        commitMessage,
        diagnostics,
        summary: status === "skipped" ? `Reused commit ${commitSha.slice(0, 7)}` : `Committed files as ${commitSha.slice(0, 7)}`,
      };
    },
    push: async (checkpoint) => {
      if (!access.pushToken) throw new GithubConnectionError("GitHub credentials are required to push changes.");
      const { target } = threadRemote(project, thread);
      const pushResult = await pushBranchIfNeeded(repo, {
        githubToken: access.pushToken,
        target: target && {
          ...target,
          canPush: Boolean(thread.githubPullRequestHeadCanPush),
          isFork: Boolean(thread.githubPullRequestIsFork),
        },
      });
      await convexMutation(api.threads.markChangesCommitted, {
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
    },
    pull_request: async (checkpoint) => {
      const { token, repositoryToken } = access;
      if (!token || !repositoryToken) throw new GithubConnectionError("GitHub credentials are required to create a pull request.");
      const prBaseBranch = checkpoint.baseBranch ?? baseBranch;
      const pullRequestContext = await readPullRequestContext(repo, {
        baseBranch: prBaseBranch,
        githubToken: repositoryToken,
      });
      if (pullRequestContext.commitsAhead < 1) {
        throw new GitWorkflowPhaseError({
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
      await convexMutation(api.threads.markPullRequestCreating, {
        threadId,
        branch: head.branch,
      });
      const findOpenPullRequest = () => fetchGithubPullRequestForBranch(
        token,
        project.repoOwner,
        project.repoName,
        head.branch,
        { base: prBaseBranch, state: "open", headOwner: head.owner },
      );
      let pull: { number: number; htmlUrl: string } | undefined =
        thread.pullRequestNumber && thread.pullRequestUrl
          ? { number: thread.pullRequestNumber, htmlUrl: thread.pullRequestUrl }
          : await findOpenPullRequest();
      let status: "succeeded" | "skipped" = "skipped";
      if (!pull) {
        const content = operation.pullRequestTitle && operation.pullRequestBody
          ? { title: operation.pullRequestTitle, body: operation.pullRequestBody }
          : await generatePullRequestContent({
              ...metadataContext,
              baseBranch: prBaseBranch,
              headBranch: head.reference,
              commitSummary: pullRequestContext.commitSummary,
              diffSummary: pullRequestContext.diffSummary,
              diffPatch: pullRequestContext.diffPatch,
              template: pullRequestContext.template,
            });
        try {
          pull = await createGithubPullRequest(token, project.repoOwner, project.repoName, {
            title: operation.pullRequestTitle ?? content.title,
            head: head.reference,
            base: prBaseBranch,
            body: operation.pullRequestBody ?? content.body,
            draft: operation.pullRequestDraft ?? false,
          });
          status = "succeeded";
        } catch (error) {
          pull = await findOpenPullRequest();
          if (!pull) throw error;
        }
      }
      await convexMutation(api.threads.markPullRequestCreated, {
        threadId,
        branch: head.branch,
        url: pull.htmlUrl,
        number: pull.number,
      });
      return {
        status,
        pullRequestNumber: pull.number,
        pullRequestUrl: pull.htmlUrl,
        summary: status === "skipped" ? `Found existing pull request #${pull.number}` : `Created pull request #${pull.number}`,
      };
    },
  };

  try {
    await executeResumableGitWorkflow({
      action: operation.requestedAction,
      phaseResults: operation.phaseResults,
      checkpoint: operation,
      handlers,
      toPhaseError,
      onPhaseStart: async (phase) => {
        await convexMutation(api.threads.startGitOperationPhase, {
          threadId,
          operationId: operation.operationId,
          phase,
        });
      },
      onPhaseComplete: async (result, checkpoint) => {
        await convexMutation(api.threads.completeGitOperationPhase, {
          threadId,
          operationId: operation.operationId,
          result,
          ...checkpoint,
        });
      },
      onPhaseFailure: async (result, failure) => {
        await convexMutation(api.threads.failGitOperation, {
          threadId,
          operationId: operation.operationId,
          result,
          failure,
        });
        if (failure.phase === "pull_request") {
          await convexMutation(api.threads.markPullRequestFailed, {
            threadId,
            error: failure.message,
          }).catch((error: unknown) => {
            console.error("Could not record the pull request failure", error);
          });
        }
      },
    });
    await convexMutation(api.threads.completeGitOperation, {
      threadId,
      operationId: operation.operationId,
    });
    const completed = await convexQuery(api.threads.getGitOperation, {
      threadId,
      operationId: operation.operationId,
    });
    if (!completed) throw new Error("The completed Git operation could not be loaded.");
    return Response.json(operationResponse(completed));
  } catch (error) {
    await releaseOperationLease();
    const latest = await convexQuery(api.threads.getGitOperation, {
      threadId,
      operationId: operation.operationId,
    }).catch(() => null);
    return failedOperationResponse(
      operation.operationId,
      toPhaseError(error, operation.currentPhase ?? "branch"),
      latest,
    );
  }
}

function beginOperation(threadId: string, projectId: string, input: GitWorkflowRequest) {
  return convexMutation(api.threads.beginGitOperation, {
    threadId,
    projectId,
    operationId: input.operationId,
    action: input.action,
    commitMessage: input.commitMessage,
    pullRequestTitle: input.title,
    pullRequestBody: input.body,
    pullRequestDraft: input.draft,
  });
}

/** Fast-forwards the thread branch from its remote while holding the thread's Git lock. */
export async function pullThreadBranch(options: {
  project: ThreadProject;
  thread: ThreadDoc;
  sandbox: ReadySandbox;
}) {
  const { project, thread } = options;
  return withThreadGitMutation({
    threadId: thread.threadId,
    action: "pull",
    run: async () => {
      const [workspace, authState] = await Promise.all([
        resolveThreadWorkspace(project.projectId, thread),
        requireWorkOSAuth(),
      ]);
      await getGithubOAuthToken(authState.user.id, authState.organizationId);
      const remote = threadRemote(project, thread);
      const githubToken = await getGithubRepositoryTokenForFullName(remote.repository);
      const repo = await openSandboxRepo({ ...options.sandbox, path: workspace.worktreePath });
      const result = await pullBranch(repo, {
        branch: workspace.featureBranch,
        githubToken,
        target: remote.target,
      });
      await convexMutation(api.threads.invalidateGitStatus, {
        threadId: thread.threadId,
        reason: "pull_rebase",
      });
      return result;
    },
  });
}
