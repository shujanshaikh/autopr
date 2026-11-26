import { createFileRoute } from "@tanstack/react-router";

import { flatErrorResponse, toApiError } from "#/lib/api-route-server";
import { fetchGithubRepositories } from "#/lib/github-api";
import { getGithubOAuthToken, requireWorkOSAuth } from "#/lib/github-oauth-server";

async function GET() {
  try {
    const authState = await requireWorkOSAuth();
    const token = await getGithubOAuthToken(authState.user.id, authState.organizationId);
    const repositories = await fetchGithubRepositories(token);

    return Response.json({ repositories });
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 502,
      code: "GITHUB_REPOSITORIES_UNAVAILABLE",
      message: "Could not load GitHub repositories.",
    }));
  }
}

export const Route = createFileRoute("/api/github/repositories")({
  server: {
    handlers: { GET },
  },
});
