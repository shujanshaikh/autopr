import { MAX_THREAD_TITLE_MESSAGE_LENGTH } from "@autopr/shared/thread-title";
import { createFileRoute } from "@tanstack/react-router";
import { SandboxRuntimeNotStartedError } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { GithubPullRequestSummary } from "@autopr/backend/convex/lib/gitStatus";
import { threadGitActions, type ThreadGitAction } from "@autopr/backend/convex/lib/threadGitActions";
import { DEFAULT_THREAD_TITLE, isTemporaryThreadFeatureBranch } from "@autopr/backend/convex/lib/threadWorktree";
import { APICallError } from "ai";
import { Effect, Option, Redacted, Schema } from "effect";
import { HttpServerRequest } from "effect/http";

import {
  ApiError,
  decodeBody,
  edge,
  failureCause,
  flatErrorResponse,
  loadThread,
  NO_STORE_HEADERS,
  orApiError,
  persistedThreadWorkspace,
  readySandbox,
  resolveThreadWorkspace,
  type RouteServices,
  runRoute,
  toApiError,
} from "#/lib/api-route-server";
import { findDemoRecordingMetadataInParts, type StoredMessageRow } from "#/lib/chat-messages";
import { ConvexServer } from "#/lib/convex-server";
import { generateBranchName, generateThreadTitle } from "#/lib/generated-git-metadata";
import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken, GithubApp, safeErrorMessage } from "#/lib/github-oauth-server";
import { openSandboxRepo, openStartedSandboxRepo, renameBranch } from "#/lib/sandbox-git-server";
import { ThreadGitMutationConflictError, withThreadGitMutation } from "#/lib/thread-git-mutation-server";
import { readThreadGitFileDiff, readThreadGitStatus, ThreadGitFileNotChangedError } from "#/lib/thread-git-status-server";
import { gitConflictResponse, pullThreadBranch, runThreadGitWorkflow } from "#/lib/thread-git-workflow-server";

type ThreadParams = { projectId: string; threadId: string };

const ThreadAction = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("generate_title"),
    message: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(MAX_THREAD_TITLE_MESSAGE_LENGTH)),
  }),
  Schema.Struct({ action: Schema.Literal("regenerate_title") }),
  Schema.Struct({
    action: Schema.Literals(threadGitActions.filter(
      (action): action is Exclude<ThreadGitAction, "view_pr"> => action !== "view_pr",
    )),
    operationId: Schema.optional(Schema.String.check(Schema.isUUID())),
    commitMessage: Schema.optional(Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(500))),
  }),
]);

const ThreadQuery = Schema.Struct({
  gitStatus: Schema.optional(Schema.String),
  gitDiff: Schema.optional(Schema.String),
  refresh: Schema.optional(Schema.String),
  recordingId: Schema.optional(Schema.String),
  prepare: Schema.optional(Schema.String),
});
type ThreadQuery = typeof ThreadQuery.Type;

/** The thread's pull request as Convex last saw it. */
function storedPullRequest(thread: Doc<"threads">): GithubPullRequestSummary | undefined {
  return thread.pullRequestNumber && thread.pullRequestUrl
    ? {
        number: thread.pullRequestNumber,
        title: thread.githubPullRequestTitle ?? thread.title,
        url: thread.pullRequestUrl,
        state: thread.githubPullRequestState ?? "unknown",
        draft: thread.githubPullRequestDraft ?? false,
      }
    : undefined;
}

/** `?gitStatus=1` refreshes and persists the thread's Git status; `?gitDiff=<file>` reads one changed file. */
const readThreadGit = Effect.fn("readThreadGit")(function* (params: ThreadParams, query: ThreadQuery) {
  const diffFile = query.gitDiff || undefined;
  const notStartedMessage = diffFile
    ? "Start the project workspace before opening this diff."
    : "Start the project workspace before refreshing Git status.";
  const { project, thread } = yield* loadThread(params);
  const sandbox = yield* readySandbox(project);
  if (project.sandboxRuntimeStatus !== "started") {
    return yield* new ApiError({ status: 409, code: "SANDBOX_RUNTIME_NOT_STARTED", message: notStartedMessage });
  }

  // Checkout-mode threads deliberately have no persisted workspace: the
  // branch can be changed from a terminal, so it must be inspected live.
  // Worktree-mode threads also use this path for first-time provisioning.
  const workspace = yield* resolveThreadWorkspace(params.projectId, thread).pipe(orApiError({
    status: 409,
    code: "THREAD_WORKSPACE_NOT_READY",
    message: "Could not prepare the thread workspace.",
  }));

  if (diffFile && (diffFile.length > 4_000 || diffFile.includes("\0"))) {
    return yield* new ApiError({ status: 400, code: "INVALID_GIT_DIFF_FILE", message: "Invalid changed file path." });
  }

  return yield* Effect.gen(function* () {
    const repo = yield* edge(() => openStartedSandboxRepo({ ...sandbox, path: workspace.worktreePath }));
    if (diffFile) {
      return Response.json({ diff: yield* edge(() => readThreadGitFileDiff(repo, diffFile)) }, { headers: NO_STORE_HEADERS });
    }

    // PR discovery is best-effort and must not hide local Git status.
    const discovery = yield* Effect.result(Effect.gen(function* () {
      const oauthToken = yield* currentUserGithubToken;
      const existing = yield* GithubApi.use((github) =>
        github.pullRequestForBranch(oauthToken, project.repoOwner, project.repoName, workspace.featureBranch));
      const githubToken = yield* GithubApp.use((app) => app.repositoryToken(project.repoOwner, project.repoName));
      return { existing, githubToken };
    }));
    if (discovery._tag === "Failure" && discovery.failure._tag !== "GithubConnectionError" && discovery.failure._tag !== "Unauthorized") {
      yield* Effect.logWarning("Could not discover the thread pull request", safeErrorMessage(discovery.failure, "GitHub unavailable."));
    }
    const discovered = discovery._tag === "Success" ? discovery.success : undefined;
    const pullRequest: GithubPullRequestSummary | undefined = discovered?.existing
      ? {
          number: discovered.existing.number,
          title: discovered.existing.title,
          url: discovered.existing.htmlUrl,
          state: discovered.existing.state,
          draft: discovered.existing.draft,
        }
      : storedPullRequest(thread);

    const status = yield* edge(() => readThreadGitStatus(repo, {
      baseBranch: workspace.baseBranch,
      repositoryUrl: project.cloneUrl,
      refreshRemote: query.refresh !== "0",
      githubToken: discovered ? Redacted.value(discovered.githubToken) : undefined,
      pullRequest,
    }));
    yield* ConvexServer.use((convex) => convex.mutation(api.threads.updateGitStatus, { threadId: params.threadId, status }));
    return Response.json({ status }, { headers: NO_STORE_HEADERS });
  }).pipe(Effect.mapError((error) => {
    const cause = failureCause(error);
    if (cause instanceof SandboxRuntimeNotStartedError) return new ApiError({ status: 409, code: cause.code, message: notStartedMessage });
    if (cause instanceof ThreadGitFileNotChangedError) return new ApiError({ status: 404, code: cause.code, message: cause.message });
    return toApiError(error, diffFile
      ? { status: 502, code: "GIT_DIFF_READ_FAILED", message: "Could not open the file diff." }
      : { status: 502, code: "GIT_STATUS_REFRESH_FAILED", message: "Could not refresh thread Git status." });
  }));
});

/** Redirects to a demo recording, or with `?prepare=1` reports whether it is uploaded yet. */
const readRecording = Effect.fn("readRecording")(function* (params: ThreadParams, query: ThreadQuery) {
  const recordingId = query.recordingId?.trim();
  const shouldPrepare = query.prepare === "1";
  if (!recordingId) return yield* new ApiError({ status: 400, code: "MISSING_RECORDING_ID", message: "Missing recordingId." });

  const convex = yield* ConvexServer;
  const [{ project }, messages] = yield* Effect.all([
    loadThread(params),
    convex.action(api.messages.listByThreadHydrated, { threadId: params.threadId }),
  ], { concurrency: "unbounded" });
  yield* readySandbox(project);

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
  const query = yield* HttpServerRequest.schemaSearchParams(ThreadQuery).pipe(Effect.orDie);
  if (query.gitStatus === "1" || query.gitDiff) {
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

/** Deletes the thread and safely removes its worktree. */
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

/**
 * A worktree that startup finished provisioning on the thread's provisional
 * branch. Null means try later; metadata jobs never provision or join a worktree.
 */
function provisionalThreadWorkspace(thread: Doc<"threads">) {
  return isTemporaryThreadFeatureBranch(thread.featureBranch, thread.threadId) ? persistedThreadWorkspace(thread) : null;
}

/**
 * Titles a new thread and, once its provisional branch is ready, renames the
 * branch to match. Lock conflicts answer 425 so the title clients retry them.
 */
const generateTitle = Effect.fn("generateThreadTitle")(function* (
  request: Request,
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
  // Codex auth only needs cookies/headers. Recreate the request from
  // primitives so framework-owned Fetch objects never cross into the
  // Node/Undici auth provider after their JSON body has been consumed.
  const metadataRequest = () => new Request(request.url, { headers: new Headers(request.headers) });
  const metadataContext = { projectId: project.projectId, threadId };
  const title = shouldGenerateTitle
    ? yield* edge(() => generateThreadTitle({
        ...metadataContext,
        request: metadataRequest(),
        message: message.slice(0, MAX_THREAD_TITLE_MESSAGE_LENGTH),
      }))
    : thread.title;
  const updated = regenerating
    ? yield* convex.mutation(api.threads.updateRegeneratedTitle, { threadId, title, expectedTitle: thread.title })
    : shouldGenerateTitle
      ? yield* convex.mutation(api.threads.updateGeneratedTitle, { threadId, title })
      : false;

  if (regenerating) return Response.json({ title, updated });

  const latestThread = yield* convex.query(api.threads.get, { threadId });
  if (!latestThread || !provisionalThreadWorkspace(latestThread)) return Response.json({ title, updated });
  const sandbox = yield* Effect.option(readySandbox(project));
  if (Option.isNone(sandbox)) return Response.json({ title, updated });

  const preferredBranch = yield* edge(() => generateBranchName({ ...metadataContext, request: metadataRequest(), message }));
  // The thread Git lock runs its body as a Promise; the body runs on this route's services.
  const run = Effect.runPromiseWith(yield* Effect.context<RouteServices>());
  const renameUnderLock = Effect.gen(function* () {
    const currentThread = yield* convex.query(api.threads.get, { threadId });
    const workspace = currentThread ? provisionalThreadWorkspace(currentThread) : null;
    if (!currentThread || !workspace || currentThread.commitStatus !== undefined || currentThread.pullRequestNumber !== undefined) {
      return currentThread?.featureBranch;
    }

    const githubToken = Redacted.value(yield* GithubApp.use((app) => app.repositoryToken(project.repoOwner, project.repoName)));
    const repo = yield* edge(() => openSandboxRepo({ ...sandbox.value, path: workspace.worktreePath }));
    const renamed = yield* edge(() => renameBranch(repo, { expectedBranch: workspace.featureBranch, preferredBranch, githubToken }));
    const persisted = yield* convex.mutation(api.threads.updateGeneratedFeatureBranch, {
      threadId,
      expectedBranch: workspace.featureBranch,
      featureBranch: renamed.branch,
    });
    if (persisted) return renamed.branch;

    yield* edge(() => renameBranch(repo, {
      expectedBranch: renamed.branch,
      preferredBranch: workspace.featureBranch,
      githubToken,
      resolveCollisions: false,
    }));
    return yield* new ApiError({
      status: 500,
      code: "TITLE_GENERATION_FAILED",
      message: "The thread changed while its generated branch name was being saved.",
    });
  });
  const branch = yield* edge(() => withThreadGitMutation({ threadId, action: "rename_branch", run: () => run(renameUnderLock) }));
  return Response.json({ title, updated, branch });
});

/** A title failure: lock conflicts answer 425, model errors keep the provider's status. */
function titleFailure(error: unknown) {
  const cause = failureCause(error);
  if (cause instanceof ThreadGitMutationConflictError) {
    return new ApiError({ status: 425, code: "GIT_OPERATION_CONFLICT", message: cause.message });
  }
  const status = APICallError.isInstance(cause) && cause.statusCode && cause.statusCode >= 400 && cause.statusCode <= 599
    ? cause.statusCode
    : 500;
  return toApiError(error, { status, code: "TITLE_GENERATION_FAILED", message: "Could not generate the thread title." });
}

const act = Effect.fn("threadAction")(function* (request: Request, params: ThreadParams) {
  const input = yield* decodeBody(ThreadAction, new ApiError({ status: 400, code: "INVALID_THREAD_ACTION", message: "Invalid thread action." }));

  if (input.action === "generate_title" || input.action === "regenerate_title") {
    return yield* Effect.flatMap(loadThread(params), (context) =>
      generateTitle(request, context, { message: input.action === "generate_title" ? input.message : undefined })).pipe(
      Effect.mapError(titleFailure),
    );
  }

  const context = yield* Effect.gen(function* () {
    const loaded = yield* loadThread(params);
    return { ...loaded, sandbox: yield* readySandbox(loaded.project) };
  }).pipe(orApiError({ status: 500, code: "GIT_OPERATION_FAILED", message: "Could not load the thread." }));

  const { action } = input;
  if (action !== "pull") {
    return yield* edge(() => runThreadGitWorkflow({
      request,
      ...context,
      input: { operationId: input.operationId ?? crypto.randomUUID(), action, commitMessage: input.commitMessage },
    }));
  }

  return yield* edge(() => pullThreadBranch(context)).pipe(
    Effect.map((pulled) => Response.json({ status: "updated", ...pulled })),
    Effect.catch((error) => {
      const cause = failureCause(error);
      return cause instanceof ThreadGitMutationConflictError
        ? Effect.succeed(gitConflictResponse(cause))
        : Effect.fail(toApiError(error, { status: 500, code: "GIT_PULL_FAILED", message: "Could not update the thread branch." }));
    }),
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
