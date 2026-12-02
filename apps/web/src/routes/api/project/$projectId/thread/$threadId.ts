import { parseThreadDiffScope } from "@autopr/shared/thread-diff";
import { MAX_THREAD_TITLE_MESSAGE_LENGTH } from "@autopr/shared/thread-title";
import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { GithubPullRequestSummary } from "@autopr/backend/convex/lib/gitStatus";
import { threadGitActions, type ThreadGitAction } from "@autopr/backend/convex/lib/threadGitActions";
import {
  DEFAULT_THREAD_TITLE,
  isTemporaryThreadFeatureBranch,
  readyThreadWorktree,
  resolveThreadBaseBranch,
} from "@autopr/backend/convex/lib/threadWorktree";
import { APICallError } from "ai";
import { Sandboxes, type SandboxRuntimeNotStartedError } from "@autopr/agent/sandbox";
import { Clock, Effect, Option, Redacted, Schema } from "effect";

import {
  ApiError,
  decodeBody,
  failureCause,
  flatErrorResponse,
  loadThread,
  NO_STORE_HEADERS,
  orApiError,
  runRoute,
  searchParams,
  threadSandbox,
  toApiError,
} from "#/lib/api-route-server";
import { findDemoRecordingMetadataInParts, type StoredMessageRow } from "#/lib/chat-messages";
import { triggerAutopilotForPullRequest } from "#/lib/autopilot-trigger";
import { triggerPilotWake } from "#/lib/pilot-trigger";
import { ConvexServer } from "#/lib/convex-server";
import { TextGenerationError } from "#/lib/harness-text-server";
import { generateBranchName, generateThreadTitle } from "#/lib/generated-git-metadata";
import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken, GithubApp, safeErrorMessage } from "#/lib/github-oauth-server";
import { loadPullRequestChecksSummary } from "#/lib/pull-request-ci-server";
import { openInspectedSandboxRepo, openSandboxRepo, renameBranch } from "#/lib/sandbox-git-server";
import { ThreadGitMutationConflictError, threadGitLock } from "#/lib/thread-git-mutation-server";
import { emptyThreadGitStatus, readThreadDiff, readThreadGitFileDiff, readThreadGitStatus } from "#/lib/thread-git-status-server";
import { gitConflictResponse, pullThreadBranch, runThreadGitWorkflow } from "#/lib/thread-git-workflow-server";

type ThreadParams = { projectId: string; threadId: string };

const ThreadAction = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("generate_title"),
    message: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(MAX_THREAD_TITLE_MESSAGE_LENGTH)),
  }),
  Schema.Struct({ action: Schema.Literal("regenerate_title") }),
  Schema.Struct({ action: Schema.Literal("set_autopilot"), enabled: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("set_pilot_archived"), archived: Schema.Boolean }),
  Schema.Struct({
    action: Schema.Literals(threadGitActions.filter(
      (action): action is Exclude<ThreadGitAction, "view_pr"> => action !== "view_pr",
    )),
    operationId: Schema.optional(Schema.String.check(Schema.isUUID())),
    commitMessage: Schema.optional(Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(500))),
  }),
]);

const readThreadQuery = searchParams("gitStatus", "gitDiff", "branchDiff", "scope", "refresh", "recordingId", "prepare");
type ThreadQuery = Effect.Success<typeof readThreadQuery>;

function storedPullRequest(thread: Doc<"threads">): GithubPullRequestSummary | undefined {
  return thread.pullRequestNumber && thread.pullRequestUrl
    ? {
        number: thread.pullRequestNumber,
        title: thread.githubPullRequestTitle ?? thread.title,
        url: thread.pullRequestUrl,
        state: thread.githubPullRequestState ?? "unknown",
        draft: thread.githubPullRequestDraft ?? false,
        ...(thread.githubPullRequestHeadSha ? { headSha: thread.githubPullRequestHeadSha } : {}),
      }
    : undefined;
}

const readThreadGit = Effect.fn("readThreadGit")(function* (params: ThreadParams, query: ThreadQuery) {
  const diffFile = query.gitDiff || undefined;
  const branchDiff = query.branchDiff === "1";
  const diffScope = parseThreadDiffScope(query.scope);
  if (!diffScope) {
    return yield* new ApiError({ status: 400, code: "INVALID_DIFF_SCOPE", message: "Invalid diff scope." });
  }
  const notStartedMessage = diffFile || branchDiff
    ? "Start this thread's machine before opening this diff."
    : "Start this thread's machine before refreshing Git status.";
  const { project, thread } = yield* loadThread(params);
  const workspace = readyThreadWorktree(thread);
  if (!workspace) {
    if (diffFile || branchDiff) {
      return yield* new ApiError({ status: 409, code: "THREAD_WORKSPACE_NOT_READY", message: "The thread workspace is not ready." });
    }
    const status = emptyThreadGitStatus(resolveThreadBaseBranch(thread, project) ?? "", yield* Clock.currentTimeMillis);
    return Response.json({ status }, { headers: NO_STORE_HEADERS });
  }
  const sandbox = yield* threadSandbox(thread);
  if (thread.sandboxRuntimeStatus !== "started") {
    return yield* new ApiError({ status: 409, code: "SANDBOX_RUNTIME_NOT_STARTED", message: notStartedMessage });
  }
  const asleep = (reason: SandboxRuntimeNotStartedError) =>
    ConvexServer.use((convex) =>
      convex.action(api.projectActions.getSandboxRuntimeStatus, params)).pipe(
      Effect.ignore,
      Effect.andThen(Effect.fail(new ApiError({ status: 409, code: reason.code, message: notStartedMessage }))),
    );

  const started = yield* Sandboxes.use((sandboxes) => sandboxes.inspect(sandbox.sandboxId)).pipe(
    Effect.catchReason("SandboxError", "SandboxRuntimeNotStartedError", asleep),
    orApiError({ status: 502, code: "GIT_STATUS_REFRESH_FAILED", message: "Could not refresh thread Git status." }),
  );

  if (diffFile && (diffFile.length > 4_000 || diffFile.includes("\0"))) {
    return yield* new ApiError({ status: 400, code: "INVALID_GIT_DIFF_FILE", message: "Invalid changed file path." });
  }

  return yield* Effect.gen(function* () {
    const repo = yield* openInspectedSandboxRepo(started, workspace.worktreePath);
    if (diffFile) {
      return Response.json({ diff: yield* readThreadGitFileDiff(repo, diffFile) }, { headers: NO_STORE_HEADERS });
    }
    if (branchDiff) {
      const diff = yield* readThreadDiff(repo, {
        baseBranch: resolveThreadBaseBranch(thread, project) ?? "",
        threadId: params.threadId,
        scope: diffScope,
      });
      return Response.json(diff, { headers: NO_STORE_HEADERS });
    }

    let discoveredPullRequest: GithubPullRequestSummary | undefined;
    let githubToken: Redacted.Redacted<string> | undefined;
    const discovery = yield* Effect.result(Effect.gen(function* () {
      const oauthToken = yield* currentUserGithubToken;
      const github = yield* GithubApi;
      const existing = yield* github.pullRequestForBranch(
        oauthToken,
        project.repoOwner,
        project.repoName,
        workspace.featureBranch,
      );
      if (existing) {
        discoveredPullRequest = {
          number: existing.number,
          title: existing.title,
          url: existing.htmlUrl,
          state: existing.state,
          draft: existing.draft,
          ...(existing.headSha ? { headSha: existing.headSha } : {}),
        };
      } else if (thread.pullRequestNumber) {
        const detail = yield* github.pullRequestDetail(
          oauthToken,
          project.repoOwner,
          project.repoName,
          thread.pullRequestNumber,
        ).pipe(Effect.orElseSucceed(() => undefined));
        if (detail) {
          discoveredPullRequest = {
            number: detail.number,
            title: detail.title,
            url: detail.htmlUrl,
            state: detail.mergedAt ? "merged" : detail.state,
            draft: detail.draft,
            headSha: detail.headSha,
          };
        }
      }
      const headSha = discoveredPullRequest?.headSha;
      if (discoveredPullRequest && discoveredPullRequest.state === "open" && headSha) {
        const checks = yield* loadPullRequestChecksSummary({
          token: oauthToken,
          owner: project.repoOwner,
          repo: project.repoName,
          headSha,
        }).pipe(Effect.orElseSucceed(() => undefined));
        if (checks) {
          discoveredPullRequest = { ...discoveredPullRequest, checks };
        }
      }
      githubToken = yield* GithubApp.use((app) => app.repositoryToken(project.repoOwner, project.repoName));
    }));
    if (discovery._tag === "Failure" && discovery.failure._tag !== "GithubConnectionError" && discovery.failure._tag !== "Unauthorized") {
      yield* Effect.logWarning("Could not discover the thread pull request", safeErrorMessage(discovery.failure, "GitHub unavailable."));
    }
    const pullRequest: GithubPullRequestSummary | undefined = discoveredPullRequest ?? storedPullRequest(thread);

    const status = yield* readThreadGitStatus(repo, {
      baseBranch: workspace.baseBranch,
      repositoryUrl: project.cloneUrl,
      refreshRemote: query.refresh !== "0",
      githubToken,
      pullRequest,
    });
    yield* ConvexServer.use((convex) => convex.mutation(api.threads.updateGitStatus, { threadId: params.threadId, status }));
    return Response.json({ status }, { headers: NO_STORE_HEADERS });
  }).pipe(
    Effect.catchReason("SandboxError", "SandboxRuntimeNotStartedError", asleep),
    Effect.catchTag("ThreadGitFileNotChangedError", (error) =>
      Effect.fail(new ApiError({ status: 404, code: error.code, message: error.message }))),
    Effect.mapError((error) => toApiError(error, diffFile || branchDiff
      ? { status: 502, code: "GIT_DIFF_READ_FAILED", message: diffFile ? "Could not open the file diff." : "Could not read the diff." }
      : { status: 502, code: "GIT_STATUS_REFRESH_FAILED", message: "Could not refresh thread Git status." })),
  );
});

const readRecording = Effect.fn("readRecording")(function* (params: ThreadParams, query: ThreadQuery) {
  const recordingId = query.recordingId?.trim();
  const shouldPrepare = query.prepare === "1";
  if (!recordingId) return yield* new ApiError({ status: 400, code: "MISSING_RECORDING_ID", message: "Missing recordingId." });

  const convex = yield* ConvexServer;
  const [, messages] = yield* Effect.all([
    loadThread(params),
    convex.action(api.messages.listByThreadHydrated, { threadId: params.threadId, role: "assistant" }),
  ], { concurrency: "unbounded" });

  const recorded = messages.some((message: StoredMessageRow) =>
    message.role === "assistant" && findDemoRecordingMetadataInParts(message.parts, recordingId));
  if (!recorded) return yield* new ApiError({ status: 404, code: "RECORDING_NOT_FOUND", message: "Recording not found on this thread." });

  const upload = yield* Effect.result(convex.action(api.recordingArtifactActions.ensureUploaded, { ...params, recordingId }));
  if (upload._tag === "Success") {
    return shouldPrepare
      ? Response.json({ status: upload.success.status, url: upload.success.url }, { headers: NO_STORE_HEADERS })
      : new Response(null, { status: 307, headers: { Location: upload.success.url, ...NO_STORE_HEADERS } });
  }
  const message = safeErrorMessage(upload.failure, "Could not load recording.");
  return shouldPrepare
    ? Response.json({ status: "preparing", error: message }, { status: 202, headers: NO_STORE_HEADERS })
    : flatErrorResponse(new ApiError({ status: 502, code: "RECORDING_UNAVAILABLE", message }));
});

const read = Effect.fn("readThread")(function* (params: ThreadParams) {
  const query = yield* readThreadQuery;
  if (query.gitStatus === "1" || query.gitDiff || query.branchDiff === "1") {
    return yield* readThreadGit(params, query).pipe(orApiError({
      status: 500,
      code: "GIT_STATUS_REFRESH_FAILED",
      message: "Could not refresh thread Git status.",
    }));
  }
  return yield* readRecording(params, query).pipe(orApiError({
    status: 502,
    code: "RECORDING_UNAVAILABLE",
    message: "Could not load recording.",
  }));
});

const remove = Effect.fn("deleteThread")(function* (params: ThreadParams) {
  const convex = yield* ConvexServer;
  const thread = yield* convex.query(api.threads.get, { threadId: params.threadId });
  if (!thread || thread.projectId !== params.projectId) {
    return yield* new ApiError({ status: 404, code: "THREAD_NOT_FOUND", message: "Thread not found." });
  }
  yield* convex.action(api.projectActions.removeThreadWithWorktree, params).pipe(orApiError({
    status: 409,
    code: "THREAD_CLEANUP_FAILED",
    message: "Could not safely clean up the thread worktree.",
  }));
  return Response.json(params);
});

function provisionalThreadWorkspace(thread: Doc<"threads">) {
  return isTemporaryThreadFeatureBranch(thread.featureBranch, thread.threadId) ? readyThreadWorktree(thread) : null;
}

const generateTitle = Effect.fn("generateThreadTitle")(function* (
  context: { project: Doc<"projects">; thread: Doc<"threads"> },
  input: { message?: string },
) {
  const { project, thread } = context;
  const { threadId } = thread;
  const convex = yield* ConvexServer;
  const regenerating = input.message === undefined;
  const message = input.message ?? (yield* convex.query(api.messages.getFirstUserMessageForTitle, { threadId })) ?? undefined;
  if (!message) {
    return yield* new ApiError({ status: 409, code: "THREAD_HAS_NO_MESSAGE", message: "Add a message before regenerating the thread title." });
  }

  const shouldGenerateTitle = regenerating || thread.title === DEFAULT_THREAD_TITLE;
  const metadataContext = { projectId: project.projectId, threadId };
  const title = shouldGenerateTitle
    ? yield* generateThreadTitle({
        ...metadataContext,
        message: message.slice(0, MAX_THREAD_TITLE_MESSAGE_LENGTH),
      }).pipe(Effect.catchTag("ThreadMachinePreparing", () => Effect.fail(new ApiError({
        status: 409,
        code: "THREAD_MACHINE_PREPARING",
        message: "The thread's machine is still being prepared; the title is generated once it is ready.",
      }))))
    : thread.title;
  const updated = regenerating
    ? yield* convex.mutation(api.threads.updateRegeneratedTitle, { threadId, title, expectedTitle: thread.title })
    : shouldGenerateTitle
      ? yield* convex.mutation(api.threads.updateGeneratedTitle, { threadId, title })
      : false;

  if (regenerating) return Response.json({ title, updated });

  const latestThread = yield* convex.query(api.threads.get, { threadId });
  if (!latestThread || !provisionalThreadWorkspace(latestThread)) return Response.json({ title, updated });
  const sandbox = yield* Effect.option(threadSandbox(latestThread));
  if (Option.isNone(sandbox)) return Response.json({ title, updated });

  const preferredBranch = yield* generateBranchName({ ...metadataContext, message });
  const branch = yield* Effect.scoped(Effect.gen(function* () {
    yield* threadGitLock(threadId, "rename_branch");
    const currentThread = yield* convex.query(api.threads.get, { threadId });
    const workspace = currentThread ? provisionalThreadWorkspace(currentThread) : null;
    if (!currentThread || !workspace || currentThread.commitStatus !== undefined || currentThread.pullRequestNumber !== undefined) {
      return currentThread?.featureBranch;
    }

    const githubToken = yield* GithubApp.use((app) => app.repositoryToken(project.repoOwner, project.repoName));
    yield* convex.mutation(api.threads.reserveThreadSandbox, { threadId, sandboxId: sandbox.value.sandboxId });
    const repo = yield* openSandboxRepo({ ...sandbox.value, path: workspace.worktreePath });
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
  }));
  return Response.json({ title, updated, branch });
});

function titleFailure(error: unknown) {
  const cause = failureCause(error);
  if (cause instanceof ThreadGitMutationConflictError) {
    return new ApiError({ status: 425, code: "GIT_OPERATION_CONFLICT", message: cause.message });
  }
  const upstream = cause instanceof TextGenerationError ? cause.cause : cause;
  const status = APICallError.isInstance(upstream) && upstream.statusCode && upstream.statusCode >= 400 && upstream.statusCode <= 599
    ? upstream.statusCode
    : 500;
  return toApiError(error, { status, code: "TITLE_GENERATION_FAILED", message: "Could not generate the thread title." });
}

const act = Effect.fn("threadAction")(function* (request: Request, params: ThreadParams) {
  const input = yield* decodeBody(ThreadAction, new ApiError({ status: 400, code: "INVALID_THREAD_ACTION", message: "Invalid thread action." }));

  if (input.action === "generate_title" || input.action === "regenerate_title") {
    return yield* Effect.flatMap(loadThread(params), (context) =>
      generateTitle(context, { message: input.action === "generate_title" ? input.message : undefined })).pipe(
      Effect.mapError(titleFailure),
    );
  }

  if (input.action === "set_autopilot") {
    yield* loadThread(params);
    const target = yield* ConvexServer.use((convex) =>
      convex.mutation(api.autopilot.setEnabled, { threadId: params.threadId, enabled: input.enabled })).pipe(
      orApiError({ status: 409, code: "AUTOPILOT_UPDATE_FAILED", message: "Could not change autopilot." }),
    );
    if (target) {
      yield* Effect.tryPromise(() => triggerAutopilotForPullRequest(target, `autopilot-enabled-${crypto.randomUUID()}`)).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Could not schedule an autopilot evaluation", cause)),
      );
    }
    return Response.json({ enabled: input.enabled });
  }

  if (input.action === "set_pilot_archived") {
    const { thread } = yield* loadThread(params);
    yield* ConvexServer.use((convex) =>
      convex.mutation(api.pilots.setArchived, { threadId: params.threadId, archived: input.archived })).pipe(
      orApiError({ status: 409, code: "PILOT_UPDATE_FAILED", message: "Could not update the Pilot." }),
    );
    if (!input.archived && thread.pilot) {
      const wake = { pilotThreadId: thread.threadId, authorId: thread.authorId, organizationId: thread.pilot.organizationId };
      yield* Effect.tryPromise(() => triggerPilotWake(wake)).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Could not wake the unarchived Pilot", cause)),
      );
    }
    return Response.json({ archived: input.archived });
  }

  const context = yield* Effect.gen(function* () {
    const loaded = yield* loadThread(params);
    const { thread } = loaded;
    const sandbox = yield* threadSandbox(thread);
    yield* ConvexServer.use((convex) => convex.mutation(api.threads.reserveThreadSandbox, {
      threadId: thread.threadId,
      sandboxId: sandbox.sandboxId,
    })).pipe(orApiError({
      status: 409,
      code: "THREAD_MACHINE_UNAVAILABLE",
      message: "The thread machine is busy. Try again shortly.",
    }));
    return { ...loaded, thread, sandbox };
  }).pipe(orApiError({ status: 500, code: "GIT_OPERATION_FAILED", message: "Could not load the thread." }));

  const { action } = input;
  if (action !== "pull") {
    const operationId = input.operationId ?? (yield* Effect.sync(() => crypto.randomUUID()));
    return yield* runThreadGitWorkflow({
      request,
      ...context,
      input: { operationId, action, commitMessage: input.commitMessage },
    });
  }

  return yield* pullThreadBranch(context).pipe(
    Effect.map((pulled) => Response.json({ status: "updated", ...pulled })),
    Effect.catchTag("ThreadGitMutationConflictError", (error) => Effect.succeed(gitConflictResponse(error))),
    orApiError({ status: 500, code: "GIT_PULL_FAILED", message: "Could not update the thread branch." }),
  );
});

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId")({
  server: {
    handlers: {
      GET: ({ request, params }) => runRoute(request, read(params)),
      POST: ({ request, params }) => runRoute(request, act(request, params)),
      DELETE: ({ request, params }) => runRoute(request, remove(params)),
    },
  },
});
