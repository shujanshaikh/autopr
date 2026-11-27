import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import { sandboxProviderLabel, sandboxProviders } from "@autopr/config/sandbox-providers";
import { Effect, Redacted, Schema } from "effect";

import { ApiError, decodeBody, edge, failureCause, readySandbox, runRoute } from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken, GithubApp, safeErrorMessage } from "#/lib/github-oauth-server";
import { createProjectSandbox, switchProjectBranch } from "#/lib/sandbox-git-server";

const CreateProjectRequest = Schema.Struct({
  repository: Schema.Struct({
    id: Schema.Number,
    fullName: Schema.String,
    owner: Schema.String,
    name: Schema.String,
    htmlUrl: Schema.String,
    cloneUrl: Schema.String,
    defaultBranch: Schema.String,
  }),
  branch: Schema.NonEmptyString,
  sandboxProvider: Schema.optional(Schema.Literals(sandboxProviders)),
});

/** Creates (or reuses) the project for a GitHub repository and branch, provisioning its sandbox. */
const createProject = Effect.gen(function* () {
  const input = yield* decodeBody(
    CreateProjectRequest,
    new ApiError({ status: 400, code: "INVALID_REPOSITORY", message: "Select a GitHub repository and branch." }),
  );
  const { repository, branch } = input;
  const sandboxProvider = input.sandboxProvider ?? "daytona";

  const token = yield* currentUserGithubToken;
  const [verifiedRepo, branches] = yield* Effect.all([
    GithubApi.use((github) => github.repository(token, repository.owner, repository.name)),
    GithubApi.use((github) => github.branches(token, repository.owner, repository.name)),
  ], { concurrency: "unbounded" });
  if (verifiedRepo.id !== repository.id) {
    return yield* new ApiError({ status: 400, code: "REPOSITORY_MISMATCH", message: "GitHub repository mismatch. Refresh and try again." });
  }
  if (!branches.some((entry) => entry.name === branch)) {
    return yield* new ApiError({ status: 404, code: "BRANCH_NOT_FOUND", message: "That branch no longer exists on GitHub." });
  }
  const repositoryToken = Redacted.value(yield* GithubApp.use((app) => app.repositoryToken(verifiedRepo.owner, verifiedRepo.name)));

  const convex = yield* ConvexServer;
  const project = yield* convex.mutation(api.projects.ensureForGithubSelection, {
    githubRepositoryId: verifiedRepo.id,
    githubUrl: verifiedRepo.htmlUrl,
    cloneUrl: verifiedRepo.cloneUrl,
    repoFullName: verifiedRepo.fullName,
    repoOwner: verifiedRepo.owner,
    repoName: verifiedRepo.name,
    defaultBranch: verifiedRepo.defaultBranch,
    repoBranch: branch,
    sandboxProvider,
  });

  if (!project.created) {
    if (project.sandboxProvider !== sandboxProvider) {
      return Response.json({
        projectId: project.projectId,
        reused: true,
        sandboxStatus: project.sandboxStatus,
        error: `This repository already uses ${sandboxProviderLabel(project.sandboxProvider)}. Delete that project before recreating it with ${sandboxProviderLabel(sandboxProvider)}.`,
      }, { status: 409 });
    }

    const existing = project.sandboxStatus === "ready" && project.sandboxId
      ? yield* convex.query(api.projects.get, { projectId: project.projectId })
      : null;
    if (existing) {
      const switched = yield* Effect.result(Effect.gen(function* () {
        const sandbox = yield* readySandbox(existing);
        yield* edge(() => switchProjectBranch({ project: { ...existing, ...sandbox }, branch, githubToken: repositoryToken }));
      }));
      if (switched._tag === "Failure") {
        const message = safeErrorMessage(failureCause(switched.failure), "Could not switch the existing project branch.");
        return Response.json({ projectId: project.projectId, reused: true, sandboxStatus: "failed", error: message }, { status: 409 });
      }
    }

    return Response.json({ projectId: project.projectId, reused: true, sandboxStatus: project.sandboxStatus });
  }

  const provisioned = yield* Effect.result(Effect.gen(function* () {
    const sandbox = yield* edge(() => createProjectSandbox({
      projectId: project.projectId,
      cloneUrl: verifiedRepo.cloneUrl,
      githubToken: repositoryToken,
      branch,
      repoName: verifiedRepo.name,
      sandboxProvider: project.sandboxProvider,
    }));
    yield* convex.action(api.projectActions.bindProvisionedSandbox, { projectId: project.projectId, sandboxId: sandbox.sandboxId });
  }));
  if (provisioned._tag === "Failure") {
    const message = safeErrorMessage(failureCause(provisioned.failure), "Could not create or clone the sandbox.");
    yield* convex.mutation(api.projects.markSandboxFailed, { projectId: project.projectId, sandboxError: message });
    return Response.json({
      projectId: project.projectId,
      reused: false,
      sandboxStatus: "failed",
      error: `Could not create or clone the sandbox: ${message}`,
    }, { status: 500 });
  }

  return Response.json({ projectId: project.projectId, reused: false, sandboxStatus: "ready" });
});

export const Route = createFileRoute("/api/projects/from-github")({
  server: {
    handlers: {
      POST: ({ request }) => runRoute(request, createProject, {
        status: 500,
        code: "PROJECT_CREATE_FAILED",
        message: "Could not create the project.",
      }),
    },
  },
});
