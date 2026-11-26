import { createFileRoute } from "@tanstack/react-router";

import { flatErrorResponse, toApiError } from "#/lib/api-route-server";
import { fetchGithubBranches } from "#/lib/github-api";
import {
  getGithubOAuthToken,
  getGithubRepositoryInstallationStatus,
  requireWorkOSAuth,
} from "#/lib/github-oauth-server";

/** A repository's branches and whether the Autopr GitHub App can write to it. */
async function GET({ owner, repo }: { owner: string; repo: string }) {
  try {
    const authState = await requireWorkOSAuth();
    const token = await getGithubOAuthToken(authState.user.id, authState.organizationId);
    const [branches, githubApp] = await Promise.all([
      fetchGithubBranches(token, owner, repo),
      getGithubRepositoryInstallationStatus(owner, repo),
    ]);

    return Response.json({ branches, githubApp });
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 502,
      code: "GITHUB_BRANCHES_UNAVAILABLE",
      message: "Could not load GitHub branches.",
    }));
  }
}

export const Route = createFileRoute("/api/github/repositories/$owner/$repo/branches")({
  server: {
    handlers: { GET: ({ params }) => GET(params) },
  },
});
