import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import { resolvedSandboxProvider, sandboxProviderKeepsDiskWhenStopped } from "@autopr/backend/convex/lib/sandboxProvider";

import { convexAction, convexQuery } from "#/lib/convex-server";
import { createProjectSandbox } from "#/lib/daytona-project-sandbox";
import {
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
    await requireWorkOSAuth();
    const project = await convexQuery(api.projects.get, { projectId });
    if (!project) {
      return Response.json({ error: "Project not found." }, { status: 404 });
    }
    if (sandboxProviderKeepsDiskWhenStopped(project.sandboxProvider)) {
      return Response.json({ error: "This project's sandbox is started from Convex." }, { status: 400 });
    }

    if (project.sandboxId) {
      const runtime = await convexAction(api.projectActions.getSandboxRuntimeStatus, {
        projectId,
        forceRefresh: true,
      });
      if (runtime.status === "started") return Response.json({ status: "started" });
    }

    const branch = project.currentBranch ?? project.repoBranch ?? project.defaultBranch;
    if (!branch) {
      return Response.json({ error: "Select a branch for this project first." }, { status: 409 });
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
    await convexAction(api.projectActions.bindProvisionedSandbox, {
      projectId,
      sandboxId: sandbox.sandboxId,
    });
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
