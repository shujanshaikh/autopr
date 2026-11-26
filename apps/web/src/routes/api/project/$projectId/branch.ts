import { createFileRoute } from "@tanstack/react-router";
import { projectRepositoryPath } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { z } from "zod";

import { ApiError, flatErrorResponse, readySandbox, toApiError } from "#/lib/api-route-server";
import { convexAction, convexQuery } from "#/lib/convex-server";
import { fetchGithubBranches } from "#/lib/github-api";
import {
  getGithubOAuthToken,
  getGithubRepositoryToken,
  requireWorkOSAuth,
} from "#/lib/github-oauth-server";
import type { ProjectSandboxBranchState } from "#/lib/project-sandbox-branch-query";
import {
  inspectRepo,
  openSandboxRepo,
  SandboxGitConflictError,
  switchProjectBranch,
} from "#/lib/sandbox-git-server";

const requestSchema = z.object({
  branch: z.string().min(1),
});

async function loadProject(projectId: string) {
  const project = await convexQuery(api.projects.get, { projectId });
  if (!project) throw new ApiError(404, "PROJECT_NOT_FOUND", "Project not found.");
  return { project, sandbox: readySandbox(project) };
}

/** The branch the project's main checkout is on, read live from the sandbox. */
async function GET(_request: Request, { projectId }: { projectId: string }) {
  try {
    const { project, sandbox } = await loadProject(projectId);
    const runtime = await convexAction(api.projectActions.getSandboxRuntimeStatus, {
      projectId,
      forceRefresh: true,
    });
    if (runtime.status !== "started") {
      return Response.json({
        available: false,
        branch: null,
        detachedHead: false,
        commitSha: "",
        hasChanges: false,
        checkedAt: runtime.checkedAt,
      } satisfies ProjectSandboxBranchState, { headers: { "Cache-Control": "private, no-store" } });
    }
    const repo = await openSandboxRepo({ ...sandbox, path: projectRepositoryPath({ ...project, ...sandbox }) });
    const inspected = await inspectRepo(repo);
    return Response.json({
      available: true,
      branch: inspected.branch || null,
      detachedHead: !inspected.branch,
      commitSha: inspected.commitSha,
      hasChanges: inspected.hasChanges,
      checkedAt: Date.now(),
    } satisfies ProjectSandboxBranchState, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 502,
      code: "SANDBOX_BRANCH_UNAVAILABLE",
      message: "Could not read the sandbox branch.",
    }));
  }
}

/** Switches the project's main checkout to another GitHub branch. */
async function POST(request: Request, { projectId }: { projectId: string }) {
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return flatErrorResponse(new ApiError(400, "INVALID_BRANCH", "Select a branch."));
  }
  const { branch } = parsed.data;

  try {
    const { project, sandbox } = await loadProject(projectId);
    const authState = await requireWorkOSAuth();
    const token = await getGithubOAuthToken(authState.user.id, authState.organizationId);
    const branches = await fetchGithubBranches(token, project.repoOwner, project.repoName);
    if (!branches.some((entry) => entry.name === branch)) {
      throw new ApiError(404, "BRANCH_NOT_FOUND", "That branch no longer exists on GitHub.");
    }
    const githubToken = await getGithubRepositoryToken(project.repoOwner, project.repoName);
    await switchProjectBranch({ project: { ...project, ...sandbox }, branch, githubToken }).catch((error: unknown) => {
      throw toApiError(error, {
        status: error instanceof SandboxGitConflictError ? 409 : 500,
        code: "BRANCH_SWITCH_FAILED",
        message: "Could not switch branches.",
      });
    });
    return Response.json({ projectId, branch, status: "ready" });
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 500,
      code: "BRANCH_SWITCH_FAILED",
      message: "Could not switch branches.",
    }));
  }
}

export const Route = createFileRoute("/api/project/$projectId/branch")({
  server: {
    handlers: {
      GET: ({ request, params }) => GET(request, params),
      POST: ({ request, params }) => POST(request, params),
    },
  },
});
