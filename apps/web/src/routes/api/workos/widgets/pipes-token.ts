import { createFileRoute } from "@tanstack/react-router";

import { flatErrorResponse, toApiError } from "#/lib/api-route-server";
import {
  getGithubAppInstallUrl,
  getGithubWidgetToken,
  requireWorkOSAuth,
} from "#/lib/github-oauth-server";

async function GET() {
  try {
    const authState = await requireWorkOSAuth();

    if (!authState.organizationId) {
      return Response.json(
        {
          code: "WORKOS_ORGANIZATION_REQUIRED",
          error:
            "Your WorkOS session does not have an organization. Create an organization in WorkOS, add this user as a member, and sign in with organization selection enabled.",
        },
        { status: 400 },
      );
    }

    const [token, githubAppInstallUrl] = await Promise.all([
      getGithubWidgetToken(authState.user.id, authState.organizationId),
      getGithubAppInstallUrl(),
    ]);

    return Response.json({ token, githubAppInstallUrl });
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 500,
      code: "WORKOS_WIDGET_TOKEN_FAILED",
      message: "Could not create a WorkOS widget token.",
    }));
  }
}

export const Route = createFileRoute("/api/workos/widgets/pipes-token")({
  server: {
    handlers: { GET },
  },
});
