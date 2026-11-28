import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import {
  githubRepositoriesMatch,
  parseGithubPullRequestReference,
} from "@autopr/backend/convex/lib/githubPullRequest";
import { Effect, Schema } from "effect";

import {
  ApiError,
  type ApiFallback,
  decodeBody,
  loadProject,
  readySandbox,
  runRoute,
  searchParams,
  toApiError,
} from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { summarizePullRequestChecks } from "#/lib/pull-request-ci";
import { GithubApi, GithubApiError } from "#/lib/github-api";
import { currentUserGithubToken, GithubApp, safeErrorMessage } from "#/lib/github-oauth-server";
import { checkoutPullRequestWorktree, openSandboxRepo } from "#/lib/sandbox-git-server";

function pullRequestError(error: unknown, fallback: ApiFallback, conflictStatuses: readonly number[] = []) {
  if (!(error instanceof GithubApiError)) return toApiError(error, fallback);
  const status = error.status === 404 || error.status === 403 || conflictStatuses.includes(error.status) ? error.status : 502;
  const message = error.status === 404
    ? "The pull request was not found or your GitHub account cannot access it."
    : error.status === 403
      ? "Your GitHub account does not have permission to read this pull request."
      : error.message;
  return new ApiError({ status, code: "GITHUB_PULL_REQUEST_UNAVAILABLE", message });
}

const readFailed = { status: 502, code: "PULL_REQUESTS_UNAVAILABLE", message: "Could not load pull requests." };
const openFailed = { status: 400, code: "PULL_REQUEST_OPEN_FAILED", message: "Could not open the pull request." };

const invalid = (code: string, message: string) => new ApiError({ status: 400, code, message });

const readPullRequests = Effect.fn("readPullRequests")(function* (projectId: string) {
  const project = yield* loadProject(projectId);
  const token = yield* currentUserGithubToken;
  const github = yield* GithubApi;
  const query = yield* searchParams("number", "view", "headSha");
  const { repoOwner: owner, repoName: repo } = project;

  if (query.number === undefined) {
    const pulls = yield* github.pullRequests(token, owner, repo);
    return Response.json({
      project: { projectId: project.projectId, repoFullName: project.repoFullName, githubUrl: project.githubUrl },
      pulls,
    });
  }

  const number = Number.parseInt(query.number, 10);
  if (!Number.isSafeInteger(number) || number < 1 || String(number) !== query.number) {
    return yield* invalid("INVALID_PULL_REQUEST_NUMBER", "Enter a valid pull request number.");
  }

  const view = query.view ?? "detail";
  if (view === "checks" || view === "files") {
    const { headSha } = query;
    if (!headSha || !/^[a-f0-9]{40}$/i.test(headSha)) {
      return yield* invalid("INVALID_HEAD_SHA", "Enter a valid pull request head SHA.");
    }
    if (view === "checks") {
      const checks = yield* github.pullRequestChecks(token, owner, repo, headSha.toLowerCase());
      const summary = summarizePullRequestChecks(checks);
      if (summary.pending === 0 && !summary.truncated && summary.total > 0) {
        yield* github.pullRequestDetail(token, owner, repo, number).pipe(
          Effect.flatMap((detail) => detail.headSha.toLowerCase() === summary.headSha.toLowerCase()
            ? ConvexServer.use((convex) => convex.mutation(api.threads.recordPullRequestCiOutcome, { projectId, number, checks: summary }))
            : Effect.void),
          Effect.catch((error) => Effect.logWarning("Could not record the pull request CI outcome", error)),
        );
      }
      return Response.json(checks);
    }
    return Response.json({ files: yield* github.pullRequestFiles(token, owner, repo, number, headSha.toLowerCase()) });
  }
  if (view === "timeline") return Response.json({ timeline: yield* github.pullRequestTimeline(token, owner, repo, number) });
  if (view !== "detail") return yield* invalid("UNKNOWN_PULL_REQUEST_VIEW", "Unknown pull request view.");
  return Response.json({ pullRequest: yield* github.pullRequestDetail(token, owner, repo, number) });
}, Effect.mapError((error) => pullRequestError(error, readFailed, [409])));

const PullRequestAction = Schema.Struct({
  action: Schema.Literals(["resolve", "create", "attach"]),
  reference: Schema.NonEmptyString,
  threadId: Schema.optional(Schema.String),
});

const openPullRequest = Effect.fn("openPullRequest")(function* (projectId: string) {
  const input = yield* decodeBody(
    PullRequestAction,
    invalid("INVALID_PULL_REQUEST_REFERENCE", "Enter a pull request reference."),
  );
  const project = yield* loadProject(projectId);
  const reference = yield* Effect.try({
    try: () => parseGithubPullRequestReference(input.reference),
    catch: (error) => toApiError(error, openFailed),
  });
  const requestedRepository = reference.owner && reference.repo
    ? `${reference.owner}/${reference.repo}`.toLowerCase()
    : project.repoFullName.toLowerCase();
  if (!githubRepositoriesMatch(requestedRepository, project.repoFullName)) {
    return Response.json({
      code: "WRONG_REPOSITORY",
      error: `PR #${reference.number} belongs to ${requestedRepository}, but this project uses ${project.repoFullName}. Select or create that project intentionally.`,
    }, { status: 409 });
  }

  const token = yield* currentUserGithubToken;
  const pullRequest = yield* GithubApi.use((github) => github.resolvePullRequest(
    token,
    reference.owner ?? project.repoOwner,
    reference.repo ?? project.repoName,
    reference.number,
  ));
  if (!githubRepositoriesMatch(pullRequest.base.repositoryFullName, project.repoFullName)) {
    return Response.json({
      code: "WRONG_REPOSITORY",
      error: `PR #${reference.number} targets ${pullRequest.base.repositoryFullName}, but this project uses ${project.repoFullName}. Select or create the matching project intentionally.`,
    }, { status: 409 });
  }
  if (input.action === "resolve") return Response.json({ pullRequest });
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
  const sandbox = yield* readySandbox(project);
  const { sandboxWorkDir } = project;
  if (!sandboxWorkDir) {
    return yield* new ApiError({ status: 409, code: "PROJECT_SANDBOX_NOT_READY", message: "Project sandbox is not ready." });
  }

  const convex = yield* ConvexServer;
  const leaseId = `pull-request-${crypto.randomUUID()}`;
  yield* Effect.acquireRelease(
    convex.mutation(api.projects.reserveBaseMachineLease, { projectId, leaseId }),
    () => convex.mutation(api.projects.releaseBaseMachineLease, { projectId, leaseId }).pipe(Effect.ignore),
  );
  const threadResult = input.action === "attach"
    ? yield* convex.mutation(api.threads.attachGithubPullRequest, { projectId, threadId: input.threadId ?? "", pullRequest })
    : yield* convex.mutation(api.threads.createFromGithubPullRequest, { projectId, pullRequest });
  const thread = yield* convex.query(api.threads.get, { threadId: threadResult.threadId });
  const worktreePath = thread?.worktreePath;
  const featureBranch = thread?.featureBranch;
  if (!thread || !worktreePath || !featureBranch) {
    return yield* new ApiError({ status: 400, code: "PULL_REQUEST_OPEN_FAILED", message: "The thread worktree metadata is incomplete." });
  }

  const checkedOut = yield* Effect.result(Effect.gen(function* () {
    const repositoryToken = yield* GithubApp.use((app) => app.repositoryTokenForFullName(pullRequest.head.repositoryFullName));
    const repo = yield* openSandboxRepo({ ...sandbox, path: sandboxWorkDir });
    const checkout = yield* checkoutPullRequestWorktree(repo, {
      worktreePath,
      localBranch: featureBranch,
      pullRequestNumber: pullRequest.number,
      headCloneUrl: pullRequest.head.cloneUrl,
      headBranch: pullRequest.head.branch,
      expectedHeadSha: pullRequest.head.sha,
      githubToken: repositoryToken,
    });
    yield* convex.mutation(api.threads.completeGithubPullRequestCheckout, { threadId: thread.threadId, worktreePath, ...checkout });
  }));
  if (checkedOut._tag === "Failure") {
    const message = safeErrorMessage(checkedOut.failure, "Could not check out the pull request branch.");
    yield* convex.mutation(api.threads.failGithubPullRequestCheckout, { threadId: thread.threadId, error: message });
    return Response.json({ code: "PULL_REQUEST_CHECKOUT_FAILED", error: message, threadId: thread.threadId }, { status: 409 });
  }

  return Response.json({ threadId: thread.threadId, reused: threadResult.reused, pullRequest });
}, Effect.scoped, Effect.mapError((error) => pullRequestError(error, openFailed)));

export const Route = createFileRoute("/api/project/$projectId/pulls")({
  server: {
    handlers: {
      GET: ({ request, params }) => runRoute(request, readPullRequests(params.projectId), readFailed),
      POST: ({ request, params }) => runRoute(request, openPullRequest(params.projectId), openFailed),
    },
  },
});
