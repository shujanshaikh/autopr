import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { resolvedSandboxProvider } from "@autopr/backend/convex/lib/sandboxProvider";

import { convexAction, convexQuery } from "#/lib/convex-server";
import {
  GithubConnectionError,
  safeErrorMessage,
  UnauthorizedError,
} from "#/lib/github-oauth-server";
import { persistedThreadWorkspace } from "#/lib/thread-workspace-server";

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

/**
 * Classifies a failure: sign-in and GitHub connection failures are 401s with
 * their own codes, anything else uses `fallback` with the error's message.
 */
export function toApiError(
  error: unknown,
  fallback: { status: number; code: string; message: string },
) {
  if (error instanceof ApiError) return error;
  if (error instanceof UnauthorizedError) return new ApiError(401, "UNAUTHORIZED", error.message);
  if (error instanceof GithubConnectionError) return new ApiError(401, "GITHUB_NOT_CONNECTED", error.message);
  return new ApiError(fallback.status, fallback.code, safeErrorMessage(error, fallback.message));
}

/** `{ code, error }`, the shape clients that read a string `error` accept. */
export function flatErrorResponse(error: ApiError, extra?: Record<string, unknown>) {
  return Response.json({ ...extra, code: error.code, error: error.message }, { status: error.status });
}

/** `{ error: { code, message } }`, the shape the thread Git clients read. */
export function nestedErrorResponse(error: ApiError) {
  return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status });
}

export type ThreadProject = Doc<"projects">;
export type ThreadDoc = Doc<"threads">;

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
export function readySandbox(project: ThreadProject) {
  if (project.sandboxStatus !== "ready" || !project.sandboxId) {
    throw new ApiError(409, "PROJECT_SANDBOX_NOT_READY", "Project sandbox is not ready.");
  }
  return {
    sandboxId: project.sandboxId,
    sandboxProvider: resolvedSandboxProvider(project.sandboxProvider),
  };
}

/**
 * The thread's workspace: durable coordinates when they are authoritative,
 * otherwise the live resolution checkout and pending-worktree modes need.
 */
export async function resolveThreadWorkspace(projectId: string, thread: ThreadDoc) {
  return persistedThreadWorkspace(thread)
    ?? await convexAction(api.projectActions.resolveThreadWorkspace, { projectId, threadId: thread.threadId });
}
