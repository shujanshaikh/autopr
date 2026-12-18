import "@tanstack/react-start/server-only";

import { createHash } from "node:crypto";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { threadMachineTarget } from "@autopr/backend/convex/lib/threadMachine";
import { readyThreadWorktree } from "@autopr/backend/convex/lib/threadWorktree";
import { Cause, Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";

import { withSessionBoat } from "#/lib/boat-credentials";
import { ConvexServer } from "#/lib/convex-server";
import { redactGitDiagnostic } from "#/lib/git-diagnostics";
import { GithubConnectionError } from "#/lib/github-api";
import { type ServerServices, ServerRuntime } from "#/lib/server-runtime";
import { WORKOS_ACCESS_TOKEN_HEADER } from "#/lib/workos-access-token";
import { Unauthorized } from "#/lib/workos-session";

export const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };
export const PRIVATE_REVALIDATE_CACHE_CONTROL = "private, max-age=60, stale-while-revalidate=300";

function weakEtag(body: string) {
  return `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 24)}"`;
}

function stripWeakPrefix(tag: string) {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
}

function matchesIfNoneMatch(header: string | undefined, etag: string) {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const target = stripWeakPrefix(etag);
  return trimmed.split(",").some((candidate) => stripWeakPrefix(candidate) === target);
}

export const cachedJsonResponse = Effect.fnUntraced(function* (
  data: unknown,
  cacheControl = PRIVATE_REVALIDATE_CACHE_CONTROL,
) {
  const { headers } = yield* HttpServerRequest.HttpServerRequest;
  const body = JSON.stringify(data);
  const etag = weakEtag(body);
  const responseHeaders = {
    "Cache-Control": cacheControl,
    ETag: etag,
    Vary: `Cookie, Authorization, ${WORKOS_ACCESS_TOKEN_HEADER}`,
  };
  if (matchesIfNoneMatch(headers["if-none-match"], etag)) {
    return new Response(null, { status: 304, headers: responseHeaders });
  }
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      ...responseHeaders,
    },
  });
});

export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
}) {}

export type ApiFallback = { status: number; code: string; message: string };

function classifiedApiError(error: unknown): ApiError | undefined {
  if (error instanceof ApiError) return error;
  if (error instanceof Unauthorized) return new ApiError({ status: 401, code: "UNAUTHORIZED", message: error.message });
  if (error instanceof GithubConnectionError) {
    return new ApiError({ status: 401, code: "GITHUB_NOT_CONNECTED", message: redactGitDiagnostic(error.message) });
  }
  return undefined;
}

export function toApiError(error: unknown, fallback: ApiFallback) {
  return classifiedApiError(error) ?? new ApiError(fallback);
}

export const orApiError = (fallback: ApiFallback) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, ApiError, R> =>
    Effect.mapError(self, (error) => toApiError(error, fallback));

export function flatErrorResponse(error: ApiError) {
  return Response.json({ code: error.code, error: error.message }, { status: error.status, headers: NO_STORE_HEADERS });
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
  fallback: ApiFallback = { status: 500, code: "INTERNAL_ERROR", message: "Could not complete the request." },
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD" && request.headers.has("cookie")) {
    const origin = request.headers.get("origin");
    const sameOrigin = origin === null ? request.headers.get("sec-fetch-site") === "same-origin" : origin === url.origin;
    if (!sameOrigin) {
      return Promise.resolve(flatErrorResponse(new ApiError({
        status: 403, code: "UNTRUSTED_ORIGIN", message: "This request must come from the app.",
      })));
    }
  }
  const respond = (failure: unknown) => Effect.succeed(flatErrorResponse(toApiError(failure, fallback)));
  return ServerRuntime.runPromise(program.pipe(
    withSessionBoat,
    Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : respond(Cause.squash(cause))),
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
    Effect.provideService(HttpServerRequest.ParsedSearchParams, HttpServerRequest.searchParamsFromURL(url)),
    Effect.withSpan(`${request.method} ${url.pathname}`),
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
}

const machineNotReady = () => new ApiError({
  status: 409,
  code: "THREAD_MACHINE_NOT_READY",
  message: "This thread's machine is not ready. Send a message to prepare it.",
});

export function threadSandbox(thread: Doc<"threads">): Effect.Effect<ReadySandbox, ApiError> {
  const target = threadMachineTarget(thread);
  return target && readyThreadWorktree(thread) ? Effect.succeed(target) : Effect.fail(machineNotReady());
}

export function resolveThreadWorkspace(thread: Doc<"threads">) {
  const ready = readyThreadWorktree(thread);
  return ready ? Effect.succeed(ready) : Effect.fail(machineNotReady());
}

