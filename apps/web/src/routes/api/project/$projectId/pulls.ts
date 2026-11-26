import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import { resolvedSandboxProvider } from "@autopr/backend/convex/lib/sandboxProvider";
import {
  fetchGithubPullRequestDetail,
  fetchGithubPullRequestChecks,
  fetchGithubPullRequestFiles,
  fetchGithubPullRequestTimeline,
  fetchGithubPullRequests,
  GithubApiError,
  resolveGithubPullRequest,
} from "#/lib/github-api";
import {
  githubRepositoriesMatch,
  parseGithubPullRequestReference,
} from "@autopr/backend/convex/lib/githubPullRequest";
import { z } from "zod";

import { ApiError, flatErrorResponse, toApiError } from "#/lib/api-route-server";
import { convexMutation, convexQuery } from "#/lib/convex-server";
import {
  getGithubOAuthToken,
  getGithubRepositoryTokenForFullName,
  requireWorkOSAuth,
  safeErrorMessage,
} from "#/lib/github-oauth-server";
import { checkoutPullRequestWorktree, openSandboxRepo } from "#/lib/sandbox-git-server";

/** Maps GitHub API failures to what the caller may see; anything else uses `fallback`. */
function pullRequestErrorResponse(
  error: unknown,
  fallback: { status: number; code: string; message: string },
  conflictStatuses: readonly number[] = [],
) {
  if (error instanceof GithubApiError) {
    const status = error.status === 404 || error.status === 403 || conflictStatuses.includes(error.status)
      ? error.status
      : 502;
    const message = error.status === 404
      ? "The pull request was not found or your GitHub account cannot access it."
      : error.status === 403
        ? "Your GitHub account does not have permission to read this pull request."
        : error.message;
    return flatErrorResponse(new ApiError(status, "GITHUB_PULL_REQUEST_UNAVAILABLE", message));
  }
  return flatErrorResponse(toApiError(error, fallback));
}

async function GET(_req: Request, { projectId }: { projectId: string }) {
  const project = await convexQuery(api.projects.get, { projectId });

  if (!project) {
    return flatErrorResponse(new ApiError(404, "PROJECT_NOT_FOUND", "Project not found."));
  }

  try {
    const authState = await requireWorkOSAuth();
    const token = await getGithubOAuthToken(authState.user.id, authState.organizationId);
    const url = new URL(_req.url);
    const rawNumber = url.searchParams.get("number");
    if (rawNumber !== null) {
      const number = Number.parseInt(rawNumber, 10);
      if (!Number.isSafeInteger(number) || number < 1 || String(number) !== rawNumber) {
        return flatErrorResponse(new ApiError(400, "INVALID_PULL_REQUEST_NUMBER", "Enter a valid pull request number."));
      }

      const view = url.searchParams.get("view") ?? "detail";
      if (view === "checks" || view === "files") {
        const headSha = url.searchParams.get("headSha");
        if (!headSha || !/^[a-f0-9]{40}$/i.test(headSha)) {
          return flatErrorResponse(new ApiError(400, "INVALID_HEAD_SHA", "Enter a valid pull request head SHA."));
        }
        if (view === "checks") {
          return Response.json(await fetchGithubPullRequestChecks(token, project.repoOwner, project.repoName, headSha.toLowerCase()));
        }
        const files = await fetchGithubPullRequestFiles(token, project.repoOwner, project.repoName, number, headSha.toLowerCase());
        return Response.json({ files });
      }
      if (view === "timeline") {
        const timeline = await fetchGithubPullRequestTimeline(token, project.repoOwner, project.repoName, number);
        return Response.json({ timeline });
      }
      if (view !== "detail") {
        return flatErrorResponse(new ApiError(400, "UNKNOWN_PULL_REQUEST_VIEW", "Unknown pull request view."));
      }

      const pullRequest = await fetchGithubPullRequestDetail(token, project.repoOwner, project.repoName, number);
      return Response.json({ pullRequest });
    }

    const pulls = await fetchGithubPullRequests(token, project.repoOwner, project.repoName);

    return Response.json({
      project: {
        projectId: project.projectId,
        repoFullName: project.repoFullName,
        githubUrl: project.githubUrl,
      },
      pulls,
    });
  } catch (error) {
    return pullRequestErrorResponse(
      error,
      { status: 502, code: "PULL_REQUESTS_UNAVAILABLE", message: "Could not load pull requests." },
      [409],
    );
  }
}

const requestSchema = z.object({
  action: z.enum(["resolve", "create", "attach"]),
  reference: z.string().min(1),
  threadId: z.string().optional(),
});

/** Resolves a pull request reference, or opens it as a thread (`create`) or on an existing one (`attach`). */
async function POST(req: Request, { projectId }: { projectId: string }) {
  const parsedBody = requestSchema.safeParse(await req.json().catch(() => null));
  if (!parsedBody.success) {
    return flatErrorResponse(new ApiError(400, "INVALID_PULL_REQUEST_REFERENCE", "Enter a pull request reference."));
  }
  const project = await convexQuery(api.projects.get, { projectId });
  if (!project) return flatErrorResponse(new ApiError(404, "PROJECT_NOT_FOUND", "Project not found."));

  try {
    const reference = parseGithubPullRequestReference(parsedBody.data.reference);
    const requestedRepository = reference.owner && reference.repo
      ? `${reference.owner}/${reference.repo}`.toLowerCase()
      : project.repoFullName.toLowerCase();
    if (!githubRepositoriesMatch(requestedRepository, project.repoFullName)) {
      return Response.json({
        code: "WRONG_REPOSITORY",
        error: `PR #${reference.number} belongs to ${requestedRepository}, but this project uses ${project.repoFullName}. Select or create that project intentionally.`,
      }, { status: 409 });
    }

    const authState = await requireWorkOSAuth();
    const token = await getGithubOAuthToken(authState.user.id, authState.organizationId);
    const pullRequest = await resolveGithubPullRequest(
      token,
      reference.owner ?? project.repoOwner,
      reference.repo ?? project.repoName,
      reference.number,
    );
    if (!githubRepositoriesMatch(pullRequest.base.repositoryFullName, project.repoFullName)) {
      return Response.json({
        code: "WRONG_REPOSITORY",
        error: `PR #${reference.number} targets ${pullRequest.base.repositoryFullName}, but this project uses ${project.repoFullName}. Select or create the matching project intentionally.`,
      }, { status: 409 });
    }
    if (parsedBody.data.action === "resolve") return Response.json({ pullRequest });
    if (pullRequest.state !== "open") {
      return Response.json({
        code: pullRequest.state === "merged" ? "PULL_REQUEST_MERGED" : "PULL_REQUEST_CLOSED",
        error: `PR #${pullRequest.number} is ${pullRequest.state}. Only open pull requests can be opened in AutoPR.`,
        pullRequest,
      }, { status: 409 });
    }
    if (!pullRequest.head.branchAvailable) {
      return Response.json({
        code: "PULL_REQUEST_BRANCH_DELETED",
        error: `The source branch ${pullRequest.head.repositoryFullName}:${pullRequest.head.branch} was deleted or is unavailable.`,
        pullRequest,
      }, { status: 410 });
    }
    const { sandboxId, sandboxWorkDir } = project;
    if (!sandboxId || !sandboxWorkDir) {
      return flatErrorResponse(new ApiError(409, "PROJECT_SANDBOX_NOT_READY", "The project sandbox is not ready."));
    }

    const threadResult = parsedBody.data.action === "attach"
      ? await convexMutation(api.threads.attachGithubPullRequest, {
          projectId,
          threadId: parsedBody.data.threadId ?? "",
          pullRequest,
        })
      : await convexMutation(api.threads.createFromGithubPullRequest, { projectId, pullRequest });
    const thread = await convexQuery(api.threads.get, { threadId: threadResult.threadId });
    if (!thread?.worktreePath || !thread.featureBranch) throw new Error("The thread worktree metadata is incomplete.");

    try {
      const repositoryToken = await getGithubRepositoryTokenForFullName(
        pullRequest.head.repositoryFullName,
      );
      const repo = await openSandboxRepo({
        sandboxId,
        sandboxProvider: resolvedSandboxProvider(project.sandboxProvider),
        path: sandboxWorkDir,
      });
      const checkout = await checkoutPullRequestWorktree(repo, {
        worktreePath: thread.worktreePath,
        localBranch: thread.featureBranch,
        pullRequestNumber: pullRequest.number,
        headCloneUrl: pullRequest.head.cloneUrl,
        headBranch: pullRequest.head.branch,
        expectedHeadSha: pullRequest.head.sha,
        githubToken: repositoryToken,
      });
      await convexMutation(api.threads.completeGithubPullRequestCheckout, {
        threadId: thread.threadId,
        worktreePath: thread.worktreePath,
        ...checkout,
      });
    } catch (error) {
      const message = safeErrorMessage(error, "Could not check out the pull request branch.");
      await convexMutation(api.threads.failGithubPullRequestCheckout, { threadId: thread.threadId, error: message });
      return Response.json({ code: "PULL_REQUEST_CHECKOUT_FAILED", error: message, threadId: thread.threadId }, { status: 409 });
    }

    return Response.json({ threadId: thread.threadId, reused: threadResult.reused, pullRequest });
  } catch (error) {
    return pullRequestErrorResponse(error, {
      status: 400,
      code: "PULL_REQUEST_OPEN_FAILED",
      message: "Could not open the pull request.",
    });
  }
}

export const Route = createFileRoute("/api/project/$projectId/pulls")({
  server: {
    handlers: {
      GET: ({ request, params }) => GET(request, params),
      POST: ({ request, params }) => POST(request, params),
    },
  },
});
