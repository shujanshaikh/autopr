import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { runRoute } from "#/lib/api-route-server";
import { GithubAccount, GithubApp } from "#/lib/github-oauth-server";
import { WorkOSSession } from "#/lib/workos-session";

const pipesToken = Effect.gen(function* () {
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const { organizationId } = auth;
  if (!organizationId) {
    return Response.json({
      code: "WORKOS_ORGANIZATION_REQUIRED",
      error:
        "Your WorkOS session does not have an organization. Create an organization in WorkOS, add this user as a member, and sign in with organization selection enabled.",
    }, { status: 400 });
  }
  const [token, githubAppInstallUrl] = yield* Effect.all([
    GithubAccount.use((account) => account.widgetToken(auth.user.id, organizationId)),
    GithubApp.use((app) => app.installUrl),
  ], { concurrency: "unbounded" });
  return Response.json({ token, githubAppInstallUrl });
});

export const Route = createFileRoute("/api/workos/widgets/pipes-token")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, pipesToken, {
        status: 500,
        code: "WORKOS_WIDGET_TOKEN_FAILED",
        message: "Could not create a WorkOS widget token.",
      }),
    },
  },
});
