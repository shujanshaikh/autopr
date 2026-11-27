/**
 * @deprecated Promise adapters over the server services, for the modules that
 * have not moved to Effect yet: sandbox and thread Git (#55) and generated Git
 * metadata (#56). Each runs on `ServerRuntime` as the current TanStack
 * request. Those PRs call the services directly and delete this module.
 */
import "@tanstack/react-start/server-only";

import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { getRequest } from "@tanstack/react-start/server";
import type { FunctionArgs, FunctionReference } from "convex/server";
import { Effect, Redacted } from "effect";
import { HttpServerRequest } from "effect/http";

import { resolveThreadWorkspace as resolveThreadWorkspaceEffect } from "#/lib/api-route-server";
import { createAuthenticatedCodexResponsesModel as createAuthenticatedCodexResponsesModelEffect } from "#/lib/codex-auth-server";
import { ConvexServer } from "#/lib/convex-server";
import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken as currentUserGithubTokenEffect, GithubAccount, GithubApp } from "#/lib/github-oauth-server";
import { type ServerServices, ServerRuntime } from "#/lib/server-runtime";
import { WorkOSSession } from "#/lib/workos-session";

const inRequest = <A, E>(effect: Effect.Effect<A, E, ServerServices | HttpServerRequest.HttpServerRequest>) =>
  ServerRuntime.runPromise(effect.pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(getRequest())),
  ));

/** @deprecated Use `ConvexServer.query`. */
export const convexQuery = <Ref extends FunctionReference<"query">>(ref: Ref, args: FunctionArgs<Ref>) =>
  inRequest(ConvexServer.use((convex) => convex.query(ref, args)));

/** @deprecated Use `ConvexServer.mutation`. */
export const convexMutation = <Ref extends FunctionReference<"mutation">>(ref: Ref, args: FunctionArgs<Ref>) =>
  inRequest(ConvexServer.use((convex) => convex.mutation(ref, args)));

/** @deprecated Use `ConvexServer.action`. */
export const convexAction = <Ref extends FunctionReference<"action">>(ref: Ref, args: FunctionArgs<Ref>) =>
  inRequest(ConvexServer.use((convex) => convex.action(ref, args)));

/** @deprecated Use `resolveThreadWorkspace` from `api-route-server`. */
export const resolveThreadWorkspace = (projectId: string, thread: Doc<"threads">) =>
  inRequest(resolveThreadWorkspaceEffect(projectId, thread));

/** @deprecated Use `WorkOSSession.requireAuth`. */
export const requireWorkOSAuth = () => inRequest(WorkOSSession.use((session) => session.requireAuth));

/** @deprecated Use `GithubAccount.oauthToken`. */
export const getGithubOAuthToken = (userId: string, organizationId?: string | null) =>
  inRequest(GithubAccount.use((account) => account.oauthToken(userId, organizationId)).pipe(Effect.map(Redacted.value)));

/** @deprecated Use `currentUserGithubToken` from `github-oauth-server`. */
export const currentUserGithubToken = () => inRequest(Effect.map(currentUserGithubTokenEffect, Redacted.value));

/** @deprecated Use `GithubApp.repositoryTokenForFullName`. */
export const getGithubRepositoryTokenForFullName = (fullName: string) =>
  inRequest(GithubApp.use((app) => app.repositoryTokenForFullName(fullName)).pipe(Effect.map(Redacted.value)));

/** @deprecated Use `GithubApi.userIdentity`. */
export const getGithubUserIdentity = (
  user: { firstName?: string | null; lastName?: string | null; email?: string | null },
  token: string,
) => inRequest(GithubApi.use((github) => github.userIdentity(user, Redacted.make(token))));

/** @deprecated Use `GithubApi.requireWriteAccess`. */
export const requireGithubRepositoryWriteAccess = (token: string, owner: string, repo: string, username: string) =>
  inRequest(GithubApi.use((github) => github.requireWriteAccess(Redacted.make(token), owner, repo, username)));

/** @deprecated Use `GithubApi.createPullRequest`. */
export const createGithubPullRequest = (
  token: string,
  owner: string,
  repo: string,
  options: { title: string; head: string; base: string; body?: string; draft?: boolean },
) => inRequest(GithubApi.use((github) => github.createPullRequest(Redacted.make(token), owner, repo, options)));

/** @deprecated Use `GithubApi.pullRequestForBranch`. */
export const fetchGithubPullRequestForBranch = (
  token: string,
  owner: string,
  repo: string,
  branch: string,
  options?: { base?: string; state?: "open" | "closed" | "all"; headOwner?: string },
) => inRequest(GithubApi.use((github) => github.pullRequestForBranch(Redacted.make(token), owner, repo, branch, options)));

/** @deprecated Use `createAuthenticatedCodexResponsesModel` from `codex-auth-server`. */
export const createAuthenticatedCodexResponsesModel = (
  options: Parameters<typeof createAuthenticatedCodexResponsesModelEffect>[0],
) => inRequest(createAuthenticatedCodexResponsesModelEffect(options));
