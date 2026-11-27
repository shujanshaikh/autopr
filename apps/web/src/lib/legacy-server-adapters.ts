/**
 * @deprecated A Promise adapter over the server services, for generated Git
 * metadata (#56), which has not moved to Effect yet. It runs on
 * `ServerRuntime` as the current TanStack request. That PR calls
 * `createAuthenticatedCodexResponsesModel` from `codex-auth-server` directly
 * and deletes this module.
 */
import "@tanstack/react-start/server-only";

import { getRequest } from "@tanstack/react-start/server";
import { Effect } from "effect";
import { HttpServerRequest } from "effect/http";

import { createAuthenticatedCodexResponsesModel as createAuthenticatedCodexResponsesModelEffect } from "#/lib/codex-auth-server";
import { ServerRuntime } from "#/lib/server-runtime";

/** @deprecated Use `createAuthenticatedCodexResponsesModel` from `codex-auth-server`. */
export const createAuthenticatedCodexResponsesModel = (
  options: Parameters<typeof createAuthenticatedCodexResponsesModelEffect>[0],
) => ServerRuntime.runPromise(createAuthenticatedCodexResponsesModelEffect(options).pipe(
  Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(getRequest())),
));
