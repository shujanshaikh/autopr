import { createFileRoute, redirect } from "@tanstack/react-router";
import { Effect } from "effect";

import { runRoute } from "#/lib/api-route-server";
import { startGithubAppUserAuthorization } from "#/lib/github-app-user-server";
import { getSafeAbsoluteRedirectUrl } from "#/lib/safe-redirect";
import { WorkOSSession } from "#/lib/workos-session";

const authorize = Effect.fn("authorizeGithubAppUser")(function* (request: Request) {
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const callback = new URL("/api/github/authorize/callback", request.url).toString();
  const returnTo = getSafeAbsoluteRedirectUrl(new URL(request.url).searchParams.get("returnTo"), request.url, "/dashboard?settings=general");
  return redirect({ href: yield* startGithubAppUserAuthorization(auth.user.id, callback, returnTo) });
});

export const Route = createFileRoute("/api/github/authorize")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, authorize(request), {
        status: 400,
        code: "GITHUB_AUTHORIZE_FAILED",
        message: "Could not start GitHub authorization.",
      }),
    },
  },
});
