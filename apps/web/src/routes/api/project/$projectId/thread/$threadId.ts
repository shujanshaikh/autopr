import { MAX_THREAD_TITLE_MESSAGE_LENGTH } from "@autopr/shared/thread-title";
import { createFileRoute } from "@tanstack/react-router";
import { SandboxRuntimeNotStartedError } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import type { GithubPullRequestSummary } from "@autopr/backend/convex/lib/gitStatus";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { DEFAULT_THREAD_TITLE, isTemporaryThreadFeatureBranch } from "@autopr/backend/convex/lib/threadWorktree";
import { APICallError } from "ai";
import { z } from "zod";

import {
  ApiError,
  flatErrorResponse,
  loadThread,
  NO_STORE_HEADERS,
  persistedThreadWorkspace,
  readySandbox,
  respondWithApiErrors,
  resolveThreadWorkspace,
  toApiError,
} from "#/lib/api-route-server";
import { convexAction, convexMutation, convexQuery } from "#/lib/convex-server";
import { findDemoRecordingMetadataInParts, type StoredMessageRow } from "#/lib/chat-messages";
import { generateBranchName, generateThreadTitle } from "#/lib/generated-git-metadata";
import { fetchGithubPullRequestForBranch } from "#/lib/github-api";
import {
  currentUserGithubToken,
  getGithubRepositoryToken,
  GithubConnectionError,
  safeErrorMessage,
} from "#/lib/github-oauth-server";
import { UnauthorizedError } from "#/lib/workos-access-token";
import {
  openSandboxRepo,
  openStartedSandboxRepo,
  renameBranch,
} from "#/lib/sandbox-git-server";
import { threadGitActions, type ThreadGitAction } from "@autopr/backend/convex/lib/threadGitActions";
import {
  readThreadGitFileDiff,
  readThreadGitStatus,
  ThreadGitFileNotChangedError,
} from "#/lib/thread-git-status-server";
import {
  gitConflictResponse,
  pullThreadBranch,
  runThreadGitWorkflow,
} from "#/lib/thread-git-workflow-server";
import { ThreadGitMutationConflictError, withThreadGitMutation } from "#/lib/thread-git-mutation-server";

type ThreadParams = { projectId: string; threadId: string };

const postRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("generate_title"),
    message: z.string().trim().min(1).max(MAX_THREAD_TITLE_MESSAGE_LENGTH),
  }),
  z.object({
    action: z.literal("regenerate_title"),
  }),
  z.object({
    action: z.enum(threadGitActions.filter(
      (action): action is Exclude<ThreadGitAction, "view_pr"> => action !== "view_pr",
    )),
    operationId: z.uuid().optional(),
    commitMessage: z.string().trim().min(1).max(500).optional(),
  }),
]);

/** `?gitStatus=1` refreshes and persists the thread's Git status; `?gitDiff=<file>` reads one changed file. */
async function readThreadGit(params: ThreadParams, searchParams: URLSearchParams) {
  const diffFile = searchParams.get("gitDiff") || undefined;
  const notStartedMessage = diffFile
    ? "Start the project workspace before opening this diff."
    : "Start the project workspace before refreshing Git status.";
  const { project, thread } = await loadThread(params);
  const sandbox = readySandbox(project);
  if (project.sandboxRuntimeStatus !== "started") {
    throw new ApiError(409, "SANDBOX_RUNTIME_NOT_STARTED", notStartedMessage);
  }

  // Checkout-mode threads deliberately have no persisted workspace: the
  // branch can be changed from a terminal, so it must be inspected live.
  // Worktree-mode threads also use this path for first-time provisioning.
  const workspace = await resolveThreadWorkspace(params.projectId, thread).catch((error: unknown) => {
    throw toApiError(error, {
      status: 409,
      code: "THREAD_WORKSPACE_NOT_READY",
      message: "Could not prepare the thread workspace.",
    });
  });

  if (diffFile && (diffFile.length > 4_000 || diffFile.includes("\0"))) {
    throw new ApiError(400, "INVALID_GIT_DIFF_FILE", "Invalid changed file path.");
  }

  try {
    const repo = await openStartedSandboxRepo({ ...sandbox, path: workspace.worktreePath });
    if (diffFile) {
      return Response.json({ diff: await readThreadGitFileDiff(repo, diffFile) }, { headers: NO_STORE_HEADERS });
    }

    let githubToken: string | undefined;
    let pullRequest: GithubPullRequestSummary | undefined = thread.pullRequestNumber && thread.pullRequestUrl
      ? {
          number: thread.pullRequestNumber,
          title: thread.githubPullRequestTitle ?? thread.title,
          url: thread.pullRequestUrl,
          state: thread.githubPullRequestState ?? "unknown",
          draft: thread.githubPullRequestDraft ?? false,
        }
      : undefined;

    try {
      const oauthToken = await currentUserGithubToken();
      const existing = await fetchGithubPullRequestForBranch(
        oauthToken,
        project.repoOwner,
        project.repoName,
        workspace.featureBranch,
      );
      if (existing) {
        pullRequest = {
          number: existing.number,
          title: existing.title,
          url: existing.htmlUrl,
          state: existing.state,
          draft: existing.draft,
        };
      }
      githubToken = await getGithubRepositoryToken(project.repoOwner, project.repoName);
    } catch (error) {
      if (!(error instanceof GithubConnectionError || error instanceof UnauthorizedError)) {
        // PR discovery is best-effort and must not hide local Git status.
        console.warn("Could not discover the thread pull request", safeErrorMessage(error, "GitHub unavailable."));
      }
    }

    const status = await readThreadGitStatus(repo, {
      baseBranch: workspace.baseBranch,
      repositoryUrl: project.cloneUrl,
      refreshRemote: searchParams.get("refresh") !== "0",
      githubToken,
      pullRequest,
    });
    await convexMutation(api.threads.updateGitStatus, { threadId: params.threadId, status });
    return Response.json({ status }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    if (error instanceof SandboxRuntimeNotStartedError) {
      throw new ApiError(409, error.code, notStartedMessage);
    }
    if (error instanceof ThreadGitFileNotChangedError) {
      throw new ApiError(404, error.code, error.message);
    }
    throw toApiError(error, diffFile
      ? { status: 502, code: "GIT_DIFF_READ_FAILED", message: "Could not open the file diff." }
      : { status: 502, code: "GIT_STATUS_REFRESH_FAILED", message: "Could not refresh thread Git status." });
  }
}

/** Redirects to a demo recording, or with `?prepare=1` reports whether it is uploaded yet. */
async function readRecording(params: ThreadParams, searchParams: URLSearchParams) {
  const recordingId = searchParams.get("recordingId")?.trim();
  const shouldPrepare = searchParams.get("prepare") === "1";
  if (!recordingId) {
    throw new ApiError(400, "MISSING_RECORDING_ID", "Missing recordingId.");
  }

  const [{ project }, messages] = await Promise.all([
    loadThread(params),
    convexAction(api.messages.listByThreadHydrated, { threadId: params.threadId }),
  ]);
  readySandbox(project);

  const recorded = messages.some((message: StoredMessageRow) =>
    message.role === "assistant" && findDemoRecordingMetadataInParts(message.parts, recordingId));
  if (!recorded) {
    throw new ApiError(404, "RECORDING_NOT_FOUND", "Recording not found on this thread.");
  }

  try {
    const upload = await convexAction(api.recordingArtifactActions.ensureUploaded, { ...params, recordingId });
    return shouldPrepare
      ? Response.json({ status: upload.status, url: upload.url }, { headers: NO_STORE_HEADERS })
      : new Response(null, { status: 307, headers: { Location: upload.url, ...NO_STORE_HEADERS } });
  } catch (error) {
    const message = safeErrorMessage(error, "Could not load recording.");
    return shouldPrepare
      ? Response.json({ status: "preparing", error: message }, { status: 202, headers: NO_STORE_HEADERS })
      : flatErrorResponse(new ApiError(502, "RECORDING_UNAVAILABLE", message));
  }
}

async function GET(request: Request, params: ThreadParams) {
  const searchParams = new URL(request.url).searchParams;
  if (searchParams.get("gitStatus") === "1" || searchParams.get("gitDiff")) {
    return readThreadGit(params, searchParams).catch((error: unknown) =>
      flatErrorResponse(toApiError(error, { status: 500, code: "GIT_STATUS_REFRESH_FAILED", message: "Could not refresh thread Git status." })));
  }
  return readRecording(params, searchParams).catch((error: unknown) =>
    flatErrorResponse(toApiError(error, { status: 502, code: "RECORDING_UNAVAILABLE", message: "Could not load recording." })));
}

async function DELETE(_request: Request, params: ThreadParams) {
  const thread = await convexQuery(api.threads.get, { threadId: params.threadId });
  if (!thread || thread.projectId !== params.projectId) {
    return flatErrorResponse(new ApiError(404, "THREAD_NOT_FOUND", "Thread not found."));
  }

  try {
    await convexAction(api.projectActions.removeThreadWithWorktree, params);
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 409,
      code: "THREAD_CLEANUP_FAILED",
      message: "Could not safely clean up the thread worktree.",
    }));
  }
  return Response.json(params);
}

/**
 * A worktree that startup finished provisioning on the thread's provisional
 * branch. Null means try later; metadata jobs never provision or join a worktree.
 */
function provisionalThreadWorkspace(thread: Doc<"threads">) {
  return isTemporaryThreadFeatureBranch(thread.featureBranch, thread.threadId)
    ? persistedThreadWorkspace(thread)
    : null;
}

/**
 * Titles a new thread and, once its provisional branch is ready, renames the
 * branch to match. Lock conflicts answer 425 so the title clients retry them.
 */
async function generateTitle(
  request: Request,
  context: Awaited<ReturnType<typeof loadThread>>,
  input: { message?: string },
) {
  const { project, thread } = context;
  const { threadId } = thread;
  const regenerating = input.message === undefined;
  const message = input.message
    ?? await convexQuery(api.messages.getFirstUserMessageForTitle, { threadId })
    ?? undefined;
  if (!message) {
    throw new ApiError(409, "THREAD_HAS_NO_MESSAGE", "Add a message before regenerating the thread title.");
  }

  const shouldGenerateTitle = regenerating || thread.title === DEFAULT_THREAD_TITLE;
  // Codex auth only needs cookies/headers. Recreate the request from
  // primitives so framework-owned Fetch objects never cross into the
  // Node/Undici auth provider after their JSON body has been consumed.
  const metadataRequest = () => new Request(request.url, { headers: new Headers(request.headers) });
  const metadataContext = { projectId: project.projectId, threadId };
  const title = shouldGenerateTitle
    ? await generateThreadTitle({ ...metadataContext, request: metadataRequest(), message: message.slice(0, MAX_THREAD_TITLE_MESSAGE_LENGTH) })
    : thread.title;
  const updated = regenerating
    ? await convexMutation(api.threads.updateRegeneratedTitle, { threadId, title, expectedTitle: thread.title })
    : shouldGenerateTitle
      ? await convexMutation(api.threads.updateGeneratedTitle, { threadId, title })
      : false;

  if (regenerating) {
    return Response.json({ title, updated });
  }

  const latestThread = await convexQuery(api.threads.get, { threadId });
  if (!latestThread || !provisionalThreadWorkspace(latestThread)) {
    return Response.json({ title, updated });
  }
  let sandbox;
  try {
    sandbox = readySandbox(project);
  } catch {
    return Response.json({ title, updated });
  }

  const preferredBranch = await generateBranchName({ ...metadataContext, request: metadataRequest(), message });
  const branch = await withThreadGitMutation({
    threadId,
    action: "rename_branch",
    run: async () => {
      const currentThread = await convexQuery(api.threads.get, { threadId });
      const workspace = currentThread ? provisionalThreadWorkspace(currentThread) : null;
      if (
        !currentThread
        || !workspace
        || currentThread.commitStatus !== undefined
        || currentThread.pullRequestNumber !== undefined
      ) {
        return currentThread?.featureBranch;
      }

      const githubToken = await getGithubRepositoryToken(project.repoOwner, project.repoName);
      const repo = await openSandboxRepo({ ...sandbox, path: workspace.worktreePath });
      const renamed = await renameBranch(repo, {
        expectedBranch: workspace.featureBranch,
        preferredBranch,
        githubToken,
      });
      const persisted = await convexMutation(api.threads.updateGeneratedFeatureBranch, {
        threadId,
        expectedBranch: workspace.featureBranch,
        featureBranch: renamed.branch,
      });
      if (persisted) return renamed.branch;

      await renameBranch(repo, {
        expectedBranch: renamed.branch,
        preferredBranch: workspace.featureBranch,
        githubToken,
        resolveCollisions: false,
      });
      throw new Error("The thread changed while its generated branch name was being saved.");
    },
  });

  return Response.json({ title, updated, branch });
}

async function POST(request: Request, params: ThreadParams) {
  const parsed = postRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return flatErrorResponse(new ApiError(400, "INVALID_THREAD_ACTION", "Invalid thread action."));
  }
  const input = parsed.data;

  if (input.action === "generate_title" || input.action === "regenerate_title") {
    try {
      return await generateTitle(request, await loadThread(params), {
        message: input.action === "generate_title" ? input.message : undefined,
      });
    } catch (error) {
      if (error instanceof ThreadGitMutationConflictError) {
        return flatErrorResponse(new ApiError(425, "GIT_OPERATION_CONFLICT", error.message));
      }
      const status = APICallError.isInstance(error) && error.statusCode && error.statusCode >= 400 && error.statusCode <= 599
        ? error.statusCode
        : 500;
      return flatErrorResponse(toApiError(error, {
        status,
        code: "TITLE_GENERATION_FAILED",
        message: "Could not generate the thread title.",
      }));
    }
  }

  let context: Awaited<ReturnType<typeof loadThread>> & { sandbox: ReturnType<typeof readySandbox> };
  try {
    const loaded = await loadThread(params);
    context = { ...loaded, sandbox: readySandbox(loaded.project) };
  } catch (error) {
    return flatErrorResponse(toApiError(error, { status: 500, code: "GIT_OPERATION_FAILED", message: "Could not load the thread." }));
  }

  if (input.action !== "pull") {
    return runThreadGitWorkflow({
      request,
      ...context,
      input: {
        operationId: input.operationId ?? crypto.randomUUID(),
        action: input.action,
        commitMessage: input.commitMessage,
      },
    });
  }

  try {
    return Response.json({ status: "updated", ...await pullThreadBranch(context) });
  } catch (error) {
    if (error instanceof ThreadGitMutationConflictError) return gitConflictResponse(error);
    return flatErrorResponse(toApiError(error, {
      status: 500,
      code: "GIT_PULL_FAILED",
      message: "Could not update the thread branch.",
    }));
  }
}

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId")({
  server: {
    handlers: {
      GET: ({ request, params }) => respondWithApiErrors(() => GET(request, params)),
      POST: ({ request, params }) => respondWithApiErrors(() => POST(request, params)),
      DELETE: ({ request, params }) => respondWithApiErrors(() => DELETE(request, params)),
    },
  },
});
