import { createFileRoute } from "@tanstack/react-router";
import { projectRepositoryPath } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { Clock, Effect, Redacted, Schema } from "effect";

import {
  ApiError,
  decodeBody,
  edge,
  failureCause,
  loadProject,
  NO_STORE_HEADERS,
  readySandbox,
  toApiError,
  runRoute,
} from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken, GithubApp } from "#/lib/github-oauth-server";
import type { ProjectSandboxBranchState } from "#/lib/project-sandbox-branch-query";
import {
  inspectRepo,
  openSandboxRepo,
  SandboxGitConflictError,
  switchProjectBranch,
} from "#/lib/sandbox-git-server";

const SwitchBranchRequest = Schema.Struct({ branch: Schema.NonEmptyString });

/** The branch the project's main checkout is on, read live from the sandbox. */
const readBranch = Effect.fn("readProjectBranch")(function* (projectId: string) {
  const project = yield* loadProject(projectId);
  const sandbox = yield* readySandbox(project);
  const runtime = yield* ConvexServer.use((convex) =>
    convex.action(api.projectActions.getSandboxRuntimeStatus, { projectId, forceRefresh: true }));
  if (runtime.status !== "started") {
    return Response.json({
      available: false,
      branch: null,
      detachedHead: false,
      commitSha: "",
      hasChanges: false,
      checkedAt: runtime.checkedAt,
    } satisfies ProjectSandboxBranchState, { headers: NO_STORE_HEADERS });
  }
  const inspected = yield* edge(async () =>
    inspectRepo(await openSandboxRepo({ ...sandbox, path: projectRepositoryPath({ ...project, ...sandbox }) })));
  return Response.json({
    available: true,
    branch: inspected.branch || null,
    detachedHead: !inspected.branch,
    commitSha: inspected.commitSha,
    hasChanges: inspected.hasChanges,
    checkedAt: yield* Clock.currentTimeMillis,
  } satisfies ProjectSandboxBranchState, { headers: NO_STORE_HEADERS });
});

const switchFailed = { status: 500, code: "BRANCH_SWITCH_FAILED", message: "Could not switch branches." };

/** Switches the project's main checkout to another GitHub branch. */
const switchBranch = Effect.fn("switchProjectBranch")(function* (projectId: string) {
  const { branch } = yield* decodeBody(SwitchBranchRequest, new ApiError({ status: 400, code: "INVALID_BRANCH", message: "Select a branch." }));
  const project = yield* loadProject(projectId);
  const sandbox = yield* readySandbox(project);
  const token = yield* currentUserGithubToken;
  const branches = yield* GithubApi.use((github) => github.branches(token, project.repoOwner, project.repoName));
  if (!branches.some((entry) => entry.name === branch)) {
    return yield* new ApiError({ status: 404, code: "BRANCH_NOT_FOUND", message: "That branch no longer exists on GitHub." });
  }
  const githubToken = yield* GithubApp.use((app) => app.repositoryToken(project.repoOwner, project.repoName));
  yield* edge(() => switchProjectBranch({ project: { ...project, ...sandbox }, branch, githubToken: Redacted.value(githubToken) })).pipe(
    Effect.mapError((error) => toApiError(error, {
      ...switchFailed,
      status: failureCause(error) instanceof SandboxGitConflictError ? 409 : 500,
    })),
  );
  return Response.json({ projectId, branch, status: "ready" });
});

export const Route = createFileRoute("/api/project/$projectId/branch")({
  server: {
    handlers: {
      GET: ({ request, params }) => runRoute(request, readBranch(params.projectId), {
        status: 502,
        code: "SANDBOX_BRANCH_UNAVAILABLE",
        message: "Could not read the sandbox branch.",
      }),
      POST: ({ request, params }) => runRoute(request, switchBranch(params.projectId), switchFailed),
    },
  },
});
