import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import {
  resolvedSandboxProvider,
  sandboxProviderLabel,
  sandboxProviders,
} from "@autopr/backend/convex/lib/sandboxProvider";
import { z } from "zod";

import { ApiError, flatErrorResponse, toApiError } from "#/lib/api-route-server";
import { convexAction, convexMutation, convexQuery } from "#/lib/convex-server";
import { fetchGithubBranches, getGithubRepository } from "#/lib/github-api";
import {
  getGithubOAuthToken,
  getGithubRepositoryToken,
  requireWorkOSAuth,
  safeErrorMessage,
} from "#/lib/github-oauth-server";
import { createProjectSandbox, switchProjectBranch } from "#/lib/sandbox-git-server";

const requestSchema = z.object({
  repository: z.object({
    id: z.number(),
    fullName: z.string(),
    owner: z.string(),
    name: z.string(),
    htmlUrl: z.string(),
    cloneUrl: z.string(),
    defaultBranch: z.string(),
  }),
  branch: z.string().min(1),
  sandboxProvider: z.enum(sandboxProviders).default("daytona"),
});

async function POST(req: Request) {
  const parsed = requestSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return flatErrorResponse(new ApiError(400, "INVALID_REPOSITORY", "Select a GitHub repository and branch."));
  }

  const { repository, branch, sandboxProvider } = parsed.data;

  try {
    const authState = await requireWorkOSAuth();
    const token = await getGithubOAuthToken(authState.user.id, authState.organizationId);
    const [verifiedRepo, branches] = await Promise.all([
      getGithubRepository(token, repository.owner, repository.name),
      fetchGithubBranches(token, repository.owner, repository.name),
    ]);

    if (verifiedRepo.id !== repository.id) {
      return flatErrorResponse(new ApiError(400, "REPOSITORY_MISMATCH", "GitHub repository mismatch. Refresh and try again."));
    }

    if (!branches.some((entry) => entry.name === branch)) {
      return flatErrorResponse(new ApiError(404, "BRANCH_NOT_FOUND", "That branch no longer exists on GitHub."));
    }
    const repositoryToken = await getGithubRepositoryToken(verifiedRepo.owner, verifiedRepo.name);

    const project = await convexMutation(api.projects.ensureForGithubSelection, {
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
        const existingProvider = sandboxProviderLabel(project.sandboxProvider);
        const selectedProvider = sandboxProviderLabel(sandboxProvider);
        return Response.json({
          projectId: project.projectId,
          reused: true,
          sandboxStatus: project.sandboxStatus,
          error: `This repository already uses ${existingProvider}. Delete that project before recreating it with ${selectedProvider}.`,
        }, { status: 409 });
      }

      const existing = project.sandboxStatus === "ready" && project.sandboxId
        ? await convexQuery(api.projects.get, { projectId: project.projectId })
        : null;
      if (existing?.sandboxId) {
        try {
          await switchProjectBranch({
            project: {
              ...existing,
              sandboxId: existing.sandboxId,
              sandboxProvider: resolvedSandboxProvider(existing.sandboxProvider),
            },
            branch,
            githubToken: repositoryToken,
          });
        } catch (error) {
          const message = safeErrorMessage(error, "Could not switch the existing project branch.");
          return Response.json({ projectId: project.projectId, reused: true, sandboxStatus: "failed", error: message }, { status: 409 });
        }
      }

      return Response.json({
        projectId: project.projectId,
        reused: true,
        sandboxStatus: project.sandboxStatus,
      });
    }

    try {
      const sandbox = await createProjectSandbox({
        projectId: project.projectId,
        cloneUrl: verifiedRepo.cloneUrl,
        githubToken: repositoryToken,
        branch,
        repoName: verifiedRepo.name,
        sandboxProvider: project.sandboxProvider,
      });

      await convexAction(api.projectActions.bindProvisionedSandbox, {
        projectId: project.projectId,
        sandboxId: sandbox.sandboxId,
      });

      return Response.json({
        projectId: project.projectId,
        reused: false,
        sandboxStatus: "ready",
      });
    } catch (error) {
      const message = safeErrorMessage(error, "Could not create or clone the sandbox.");
      await convexMutation(api.projects.markSandboxFailed, {
        projectId: project.projectId,
        sandboxError: message,
      });

      return Response.json(
        {
          projectId: project.projectId,
          reused: false,
          sandboxStatus: "failed",
          error: `Could not create or clone the sandbox: ${message}`,
        },
        { status: 500 },
      );
    }
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 500,
      code: "PROJECT_CREATE_FAILED",
      message: "Could not create the project.",
    }));
  }
}

export const Route = createFileRoute("/api/projects/from-github")({
  server: {
    handlers: { POST: async ({ request }: { request: Request }) => POST(request) },
  },
});
