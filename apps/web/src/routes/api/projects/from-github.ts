import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import { Effect, Schema } from "effect";

import { ApiError, decodeBody, runRoute } from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { GithubApi, GithubConnectionError } from "#/lib/github-api";
import { currentUserGithubToken, GithubApp } from "#/lib/github-oauth-server";

const CreateProjectRequest = Schema.Struct({
  repository: Schema.Struct({
    id: Schema.Number,
    fullName: Schema.String,
    owner: Schema.String,
    name: Schema.String,
    defaultBranch: Schema.String,
  }),
  branch: Schema.NonEmptyString,
});

const createProject = Effect.gen(function* () {
  const input = yield* decodeBody(
    CreateProjectRequest,
    new ApiError({ status: 400, code: "INVALID_REPOSITORY", message: "Select a GitHub repository and branch." }),
  );
  const { repository, branch } = input;

  const token = yield* currentUserGithubToken;
  const [verifiedRepo, verifiedBranch] = yield* Effect.all([
    GithubApi.use((github) => github.repository(token, repository.owner, repository.name)),
    GithubApi.use((github) => github.branch(token, repository.owner, repository.name, branch)),
  ], { concurrency: "unbounded" });
  if (verifiedRepo.id !== repository.id) {
    return yield* new ApiError({ status: 400, code: "REPOSITORY_MISMATCH", message: "GitHub repository mismatch. Refresh and try again." });
  }
  if (!verifiedBranch || verifiedBranch.name !== branch) {
    return yield* new ApiError({ status: 404, code: "BRANCH_NOT_FOUND", message: "That branch no longer exists on GitHub." });
  }
  const { installed } = yield* GithubApp.use((app) => app.installationStatus(verifiedRepo.owner, verifiedRepo.name));
  if (!installed) {
    return yield* new GithubConnectionError({ message: "Install the Autopr GitHub App on this repository before opening it in a sandbox." });
  }

  const project = yield* ConvexServer.use((convex) => convex.mutation(api.projects.ensureForGithubSelection, {
    githubRepositoryId: verifiedRepo.id,
    githubUrl: verifiedRepo.htmlUrl,
    cloneUrl: verifiedRepo.cloneUrl,
    repoFullName: verifiedRepo.fullName,
    repoOwner: verifiedRepo.owner,
    repoName: verifiedRepo.name,
    defaultBranch: verifiedRepo.defaultBranch,
    repoBranch: branch,
  }));
  return Response.json({ projectId: project.projectId });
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
