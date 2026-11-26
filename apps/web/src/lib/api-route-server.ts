import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { threadUsesWorktree } from "@autopr/backend/convex/lib/threadWorktree";
import { resolvedSandboxProvider } from "@autopr/config/sandbox-providers";
import { GrokOAuthError } from "@autopr/grok/core";

import { CodexConnectionError } from "#/lib/codex-auth-runtime-server";
import { convexAction, convexQuery } from "#/lib/convex-server";
import { GithubConnectionError, safeErrorMessage } from "#/lib/github-oauth-server";
import { GrokConnectionError } from "#/lib/grok-auth-runtime-server";
import { UnauthorizedError } from "#/lib/workos-access-token";

/** For responses that carry per-user, live state. */
export const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

/** An expected API failure with the status and code a route responds with. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Sign-in, GitHub connection and model provider failures keep their own status; other errors are unclassified. */
function classifiedApiError(error: unknown, code: string) {
  if (error instanceof ApiError) return error;
  if (error instanceof UnauthorizedError) return new ApiError(401, "UNAUTHORIZED", error.message);
  if (error instanceof GithubConnectionError) return new ApiError(401, "GITHUB_NOT_CONNECTED", error.message);
  if (error instanceof CodexConnectionError || error instanceof GrokConnectionError || error instanceof GrokOAuthError) {
    return new ApiError(error.status, code, error.message);
  }
  return undefined;
}

/** Classifies a failure; an unclassified one uses `fallback` with the error's message. */
export function toApiError(
  error: unknown,
  fallback: { status: number; code: string; message: string },
) {
  return classifiedApiError(error, fallback.code)
    ?? new ApiError(fallback.status, fallback.code, safeErrorMessage(error, fallback.message));
}

/** `{ code, error }`, the shape clients that read a string `error` accept. */
export function flatErrorResponse(error: ApiError, extra?: Record<string, unknown>) {
  return Response.json({ ...extra, code: error.code, error: error.message }, { status: error.status });
}

/** Runs a route handler; a classified failure becomes its flat error response, anything else is rethrown. */
export async function respondWithApiErrors(handler: () => Promise<Response>) {
  try {
    return await handler();
  } catch (error) {
    const apiError = classifiedApiError(error, "REQUEST_FAILED");
    if (apiError) return flatErrorResponse(apiError);
    throw error;
  }
}

/** Loads a project for the signed-in user; a missing or foreign project is a 404. */
export async function loadProject(projectId: string) {
  const project = await convexQuery(api.projects.get, { projectId });
  if (!project) throw new ApiError(404, "PROJECT_NOT_FOUND", "Project not found.");
  return project;
}

/** Loads a project's thread for the signed-in user; a missing or foreign thread is a 404. */
export async function loadThread(params: { projectId: string; threadId: string }) {
  const [project, thread] = await Promise.all([
    convexQuery(api.projects.get, { projectId: params.projectId }),
    convexQuery(api.threads.get, { threadId: params.threadId }),
  ]);
  if (!project || !thread || thread.projectId !== params.projectId) {
    throw new ApiError(404, "THREAD_NOT_FOUND", "Thread not found.");
  }
  return { project, thread };
}

/** The project's provisioned sandbox; a sandbox that is not ready is a 409. */
export function readySandbox(project: Doc<"projects">) {
  if (project.sandboxStatus !== "ready" || !project.sandboxId) {
    throw new ApiError(409, "PROJECT_SANDBOX_NOT_READY", "Project sandbox is not ready.");
  }
  return {
    sandboxId: project.sandboxId,
    sandboxProvider: resolvedSandboxProvider(project.sandboxProvider),
  };
}

/**
 * Worktree coordinates that are already durable in Convex, so passive reads and
 * resumed operations skip provisioning. Null means the worktree still needs the
 * resolve/provision path. Unlike the backend's readyThreadWorktree, this accepts
 * legacy worktrees persisted without a status or head SHA.
 */
export function persistedThreadWorkspace(thread: Pick<
  Doc<"threads">,
  "workspaceMode" | "worktreeStatus" | "baseBranch" | "featureBranch" | "worktreePath" | "headSha" | "upstreamBranch"
>) {
  // Checkout-mode branches can change through the terminal or another Git
  // client, so cached Convex metadata is not authoritative there.
  if (!threadUsesWorktree(thread)) return null;

  const { baseBranch, featureBranch, worktreePath } = thread;
  if ((thread.worktreeStatus !== undefined && thread.worktreeStatus !== "ready") || !baseBranch || !featureBranch || !worktreePath) {
    return null;
  }
  return {
    workspaceMode: "worktree" as const,
    baseBranch,
    featureBranch,
    worktreePath,
    headSha: thread.headSha,
    upstreamBranch: thread.upstreamBranch,
  };
}

/**
 * The thread's workspace: durable coordinates when they are authoritative,
 * otherwise the live resolution checkout and pending-worktree modes need.
 */
export async function resolveThreadWorkspace(projectId: string, thread: Doc<"threads">) {
  return persistedThreadWorkspace(thread)
    ?? await convexAction(api.projectActions.resolveThreadWorkspace, { projectId, threadId: thread.threadId });
}
