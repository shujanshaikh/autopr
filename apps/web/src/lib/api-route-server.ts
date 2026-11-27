import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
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

/** For responses that carry per-user, live state. */
export const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

/** An expected API failure with the status and code a route responds with. */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
}) {}

/**
 * A Promise API a route awaits, from a module not on Effect yet (sandbox and
 * thread Git, title generation), rejected. Classification reads its `cause`.
 */
export class EdgeCallFailed extends Schema.TaggedError<EdgeCallFailed>()("EdgeCallFailed", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return safeErrorMessage(this.cause, "Something went wrong.");
  }
}

/** What a failure stands for: the rejection an `EdgeCallFailed` carries, or the failure itself. */
export const failureCause = (failure: unknown): unknown =>
  // An edge call can run route code that awaits another edge call, so causes can nest.
  failure instanceof EdgeCallFailed ? failureCause(failure.cause) : failure;

/** Awaits a Promise API at the route's edge; see `EdgeCallFailed`. */
export const edge = <A>(evaluate: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => new EdgeCallFailed({ cause }) });

/** The status, code and message a route answers with when a failure is not classified. */
export type ApiFallback = { status: number; code: string; message: string };

/** The status a web API answers with for an xAI OAuth failure. */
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

/** Sign-in, GitHub connection and model provider failures keep their own status; other failures are unclassified. */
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

/** Classifies a failure; an unclassified one uses `fallback` with the failure's message. */
export function toApiError(error: unknown, fallback: ApiFallback) {
  return classifiedApiError(error, fallback.code)
    ?? new ApiError({ ...fallback, message: safeErrorMessage(failureCause(error), fallback.message) });
}

/** Classifies every failure of a step now, with `fallback` for what stays unclassified. */
export const orApiError = (fallback: ApiFallback) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, ApiError, R> =>
    Effect.mapError(self, (error) => toApiError(error, fallback));

/** `{ code, error }`, the shape clients that read a string `error` accept. */
export function flatErrorResponse(error: ApiError, extra?: Record<string, unknown>) {
  return Response.json({ ...extra, code: error.code, error: error.message }, { status: error.status });
}

/** The request's JSON body decoded with `schema`; a missing, unreadable or invalid body fails with `invalid`. */
export const decodeBody = <A, RD>(schema: Schema.ConstraintDecoder<A, RD>, invalid: ApiError) =>
  HttpServerRequest.schemaBodyJson(schema).pipe(Effect.mapError(() => invalid));

/** The request's query values for `names`, read like `URLSearchParams.get`: a repeated key yields its first value. */
export const searchParams = <const Names extends ReadonlyArray<string>>(...names: Names) =>
  HttpServerRequest.ParsedSearchParams.use((params) => Effect.succeed(
    Object.fromEntries(names.map((name) => {
      const value = params[name];
      return [name, Array.isArray(value) ? value[0] : value];
    })) as { readonly [Name in Names[number]]: string | undefined }));

/** What a route program may use: the server services and the request it answers. */
export type RouteServices = ServerServices | HttpServerRequest.HttpServerRequest | HttpServerRequest.ParsedSearchParams;

/**
 * Runs a route program on the server runtime: the one place failures become
 * responses. An `ApiError`, sign-in, GitHub connection or model provider
 * failure becomes its flat error response. With a `fallback`, any other
 * failure or defect answers it with the failure's message; without one it is
 * rethrown for the framework to answer.
 */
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

/** Loads a project for the signed-in user; a missing or foreign project is a 404. */
export const loadProject = Effect.fn("loadProject")(function* (projectId: string) {
  const project = yield* ConvexServer.use((convex) => convex.query(api.projects.get, { projectId }));
  if (!project) return yield* new ApiError({ status: 404, code: "PROJECT_NOT_FOUND", message: "Project not found." });
  return project;
});

/** Loads a project's thread for the signed-in user; a missing or foreign thread is a 404. */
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

/** A project's provisioned sandbox. */
export interface ReadySandbox {
  readonly sandboxId: string;
  readonly sandboxProvider: ReturnType<typeof resolvedSandboxProvider>;
}

/** The project's provisioned sandbox; a sandbox that is not ready is a 409. */
export function readySandbox(project: Doc<"projects">): Effect.Effect<ReadySandbox, ApiError> {
  return project.sandboxStatus !== "ready" || !project.sandboxId
    ? Effect.fail(new ApiError({ status: 409, code: "PROJECT_SANDBOX_NOT_READY", message: "Project sandbox is not ready." }))
    : Effect.succeed({ sandboxId: project.sandboxId, sandboxProvider: resolvedSandboxProvider(project.sandboxProvider) });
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
export const resolveThreadWorkspace = Effect.fn("resolveThreadWorkspace")(function* (projectId: string, thread: Doc<"threads">) {
  const persisted = persistedThreadWorkspace(thread);
  if (persisted) return persisted;
  return yield* ConvexServer.use((convex) =>
    convex.action(api.projectActions.resolveThreadWorkspace, { projectId, threadId: thread.threadId }));
});
