import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { threadMachineRestoring, threadOwnsMachine, threadSandboxTarget } from "@autopr/backend/convex/lib/threadMachine";
import { threadUsesWorktree } from "@autopr/backend/convex/lib/threadWorktree";
import { resolvedSandboxProvider } from "@autopr/config/sandbox-providers";
import { GrokOAuthError } from "@autopr/grok/core";
import { Cause, Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";

import { CodexConnectionError } from "#/lib/codex-auth-runtime-server";
import { ConvexServer } from "#/lib/convex-server";
import { GithubConnectionError } from "#/lib/github-api";
import { safeErrorMessage } from "#/lib/github-oauth-server";
import { GrokConnectionError } from "#/lib/grok-auth-runtime-server";
import { type ServerServices, ServerRuntime } from "#/lib/server-runtime";
import { Unauthorized } from "#/lib/workos-session";

export const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
}) {}

export class EdgeCallFailed extends Schema.TaggedError<EdgeCallFailed>()("EdgeCallFailed", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return safeErrorMessage(this.cause, "Something went wrong.");
  }
}

export const failureCause = (failure: unknown): unknown =>
  failure instanceof EdgeCallFailed ? failureCause(failure.cause) : failure;

export const edge = <A>(evaluate: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => new EdgeCallFailed({ cause }) });

export type ApiFallback = { status: number; code: string; message: string };

function grokOAuthStatus(error: GrokOAuthError) {
  switch (error.reason._tag) {
    case "ErrorResponse":
      return error.reason.status;
    case "InvalidResponse":
    case "TransportError":
      return 502;
    default:
      return 400;
  }
}

function classifiedApiError(failure: unknown, code: string): ApiError | undefined {
  const error = failureCause(failure);
  if (error instanceof ApiError) return error;
  if (error instanceof Unauthorized) return new ApiError({ status: 401, code: "UNAUTHORIZED", message: error.message });
  if (error instanceof GithubConnectionError) {
    return new ApiError({ status: 401, code: "GITHUB_NOT_CONNECTED", message: error.message });
  }
  if (error instanceof CodexConnectionError || error instanceof GrokConnectionError) {
    return new ApiError({ status: error.status, code, message: error.message });
  }
  if (error instanceof GrokOAuthError) return new ApiError({ status: grokOAuthStatus(error), code, message: error.message });
  return undefined;
}

export function toApiError(error: unknown, fallback: ApiFallback) {
  return classifiedApiError(error, fallback.code)
    ?? new ApiError({ ...fallback, message: safeErrorMessage(failureCause(error), fallback.message) });
}

export const orApiError = (fallback: ApiFallback) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, ApiError, R> =>
    Effect.mapError(self, (error) => toApiError(error, fallback));

export function flatErrorResponse(error: ApiError, extra?: Record<string, unknown>) {
  return Response.json({ ...extra, code: error.code, error: error.message }, { status: error.status });
}

export const decodeBody = <A, RD>(schema: Schema.ConstraintDecoder<A, RD>, invalid: ApiError) =>
  HttpServerRequest.schemaBodyJson(schema).pipe(Effect.mapError(() => invalid));

export const searchParams = <const Names extends ReadonlyArray<string>>(...names: Names) =>
  HttpServerRequest.ParsedSearchParams.use((params) => Effect.succeed(
    Object.fromEntries(names.map((name) => {
      const value = params[name];
      return [name, Array.isArray(value) ? value[0] : value];
    })) as { readonly [Name in Names[number]]: string | undefined }));

export type RouteServices = ServerServices | HttpServerRequest.HttpServerRequest | HttpServerRequest.ParsedSearchParams;

export function runRoute<E>(
  request: Request,
  program: Effect.Effect<Response, E, RouteServices>,
  fallback?: ApiFallback,
): Promise<Response> {
  const respond = (failure: unknown) => {
    const apiError = fallback ? toApiError(failure, fallback) : classifiedApiError(failure, "REQUEST_FAILED");
    return apiError ? Effect.succeed(flatErrorResponse(apiError)) : Effect.die(failure);
  };
  return ServerRuntime.runPromise(program.pipe(
    Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : respond(Cause.squash(cause))),
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
    Effect.provideService(HttpServerRequest.ParsedSearchParams, HttpServerRequest.searchParamsFromURL(new URL(request.url))),
    Effect.withSpan(`${request.method} ${new URL(request.url).pathname}`),
  ));
}

export const loadProject = Effect.fn("loadProject")(function* (projectId: string) {
  const project = yield* ConvexServer.use((convex) => convex.query(api.projects.get, { projectId }));
  if (!project) return yield* new ApiError({ status: 404, code: "PROJECT_NOT_FOUND", message: "Project not found." });
  return project;
});

export const loadThread = Effect.fn("loadThread")(function* (params: { projectId: string; threadId: string }) {
  const convex = yield* ConvexServer;
  const [project, thread] = yield* Effect.all([
    convex.query(api.projects.get, { projectId: params.projectId }),
    convex.query(api.threads.get, { threadId: params.threadId }),
  ], { concurrency: "unbounded" });
  if (!project || !thread || thread.projectId !== params.projectId) {
    return yield* new ApiError({ status: 404, code: "THREAD_NOT_FOUND", message: "Thread not found." });
  }
  return { project, thread };
});

export interface ReadySandbox {
  readonly sandboxId: string;
  readonly sandboxProvider: ReturnType<typeof resolvedSandboxProvider>;
}

export function readySandbox(project: Doc<"projects">): Effect.Effect<ReadySandbox, ApiError> {
  return project.sandboxStatus !== "ready" || !project.sandboxId
    ? Effect.fail(new ApiError({ status: 409, code: "PROJECT_SANDBOX_NOT_READY", message: "Project sandbox is not ready." }))
    : Effect.succeed({ sandboxId: project.sandboxId, sandboxProvider: resolvedSandboxProvider(project.sandboxProvider) });
}

export function threadSandbox(project: Doc<"projects">, thread: Doc<"threads">): Effect.Effect<ReadySandbox, ApiError> {
  const target = threadSandboxTarget(project, thread);
  if (target && threadMachineRestoring(thread)) {
    return Effect.fail(new ApiError({
      status: 409,
      code: "THREAD_MACHINE_RESTORING",
      message: "This thread's new machine is waiting for its branch to be restored. Send a message to finish.",
    }));
  }
  if (target) return Effect.succeed(target);
  return Effect.fail(threadOwnsMachine(thread)
    ? new ApiError({
        status: 409,
        code: "THREAD_MACHINE_NOT_READY",
        message: "This thread's machine was deleted after 14 days asleep. Send a message to create a new one.",
      })
    : new ApiError({ status: 409, code: "PROJECT_SANDBOX_NOT_READY", message: "Project sandbox is not ready." }));
}

export function persistedThreadWorkspace(thread: Pick<
  Doc<"threads">,
  "workspaceMode" | "worktreeStatus" | "baseBranch" | "featureBranch" | "worktreePath" | "headSha" | "upstreamBranch"
>) {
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

export const resolveThreadWorkspace = Effect.fn("resolveThreadWorkspace")(function* (projectId: string, thread: Doc<"threads">) {
  const persisted = persistedThreadWorkspace(thread);
  if (persisted) return persisted;
  return yield* ConvexServer.use((convex) =>
    convex.action(api.projectActions.resolveThreadWorkspace, { projectId, threadId: thread.threadId }));
});

export const provisionedThread = Effect.fn("provisionedThread")(function* (projectId: string, thread: Doc<"threads">) {
  if (!threadUsesWorktree(thread) || persistedThreadWorkspace(thread)) return thread;
  yield* resolveThreadWorkspace(projectId, thread);
  return (yield* ConvexServer.use((convex) => convex.query(api.threads.get, { threadId: thread.threadId }))) ?? thread;
});
