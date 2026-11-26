import { createFileRoute } from "@tanstack/react-router";
import { ConvexError } from "convex/values";
import { api } from "@autopr/backend/convex/_generated/api";
import { getGithubRepository } from "@autopr/backend/convex/lib/github_oauth";
import { resolvedSandboxProvider, sandboxProviderKeepsDiskWhenStopped } from "@autopr/backend/convex/lib/sandboxProvider";

import { convexAction, convexQuery } from "#/lib/convex-server";
import { createProjectSandbox, deleteProjectSandbox } from "#/lib/daytona-project-sandbox";
import {
  getGithubOAuthToken,
  getGithubRepositoryToken,
  GithubConnectionError,
  requireWorkOSAuth,
  safeErrorMessage,
} from "#/lib/github-oauth-server";

/**
 * Starts a project whose provider deleted its sandbox on Stop (Boat): creates a
 * new sandbox, clones the current branch with the user's GitHub token, and binds it.
 */
async function POST(_req: Request, { params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;

  try {
    const authState = await requireWorkOSAuth();
    const project = await convexQuery(api.projects.get, { projectId });
    if (!project) {
      return Response.json({ error: "Project not found." }, { status: 404 });
    }
    if (sandboxProviderKeepsDiskWhenStopped(project.sandboxProvider)) {
      return Response.json({ error: "This project's sandbox is started from Convex." }, { status: 400 });
    }

    if (project.sandboxStatus !== "ready" || !project.sandboxId) {
      return Response.json({ error: "Project sandbox is not ready yet." }, { status: 409 });
    }

    const runtime = await convexAction(api.projectActions.getSandboxRuntimeStatus, {
      projectId,
      forceRefresh: true,
    });
    if (runtime.status === "started") return Response.json({ status: "started" });

    const branch = project.currentBranch ?? project.repoBranch ?? project.defaultBranch;
    if (!branch) {
      return Response.json({ error: "Select a branch for this project first." }, { status: 409 });
    }
    // The app's installation token can read any installed repository: check that this user can too.
    const userToken = await getGithubOAuthToken(authState.user.id, authState.organizationId);
    const repository = await getGithubRepository(userToken, project.repoOwner, project.repoName);
    if (repository.id !== project.githubRepositoryId) {
      return Response.json({ error: "GitHub repository mismatch. Recreate the project." }, { status: 409 });
    }
    const repositoryToken = await getGithubRepositoryToken(project.repoOwner, project.repoName);
    const sandbox = await createProjectSandbox({
      projectId,
      cloneUrl: project.cloneUrl,
      githubToken: repositoryToken,
      branch,
      repoName: project.repoName,
      sandboxProvider: resolvedSandboxProvider(project.sandboxProvider),
    });
    try {
      await convexAction(api.projectActions.bindProvisionedSandbox, {
        projectId,
        sandboxId: sandbox.sandboxId,
        replacesSandboxId: project.sandboxId,
      });
    } catch (error) {
      // Only a rejection proves the candidate is unbound; a lost response may have bound it.
      if (!(error instanceof ConvexError)) throw error;
      await deleteProjectSandbox(sandbox.sandboxId, sandbox.sandboxProvider).catch(() => undefined);
      if (error.data?.code === "SANDBOX_REPLACED") return Response.json({ status: "started" });
      throw error;
    }
    return Response.json({ status: "started" });
  } catch (error) {
    if (error instanceof GithubConnectionError) {
      return Response.json({ code: "GITHUB_NOT_CONNECTED", error: error.message }, { status: 401 });
    }
    return Response.json({ error: safeErrorMessage(error, "Could not create a new sandbox.") }, { status: 500 });
  }
}

export const Route = createFileRoute("/api/project/$projectId/sandbox")({
  server: {
    handlers: {
      POST: async ({ request, params }: { request: Request; params: { projectId: string } }) =>
        POST(request, { params: Promise.resolve(params) }),
    },
  },
});
