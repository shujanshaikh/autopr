import { createFileRoute, redirect } from "@tanstack/react-router";
import { Effect } from "effect";

import { runRoute } from "#/lib/api-route-server";
import { GithubAccount, safeErrorMessage } from "#/lib/github-oauth-server";
import { getSafeAbsoluteRedirectUrl } from "#/lib/safe-redirect";
import { WorkOSSession } from "#/lib/workos-session";

const failed = (error: unknown, status: number) =>
  Response.json({ error: safeErrorMessage(error, "Could not start GitHub authorization.") }, { status });

/** Sends the signed-in user to GitHub through WorkOS Pipes, returning to `returnTo`. */
const connect = Effect.fn("connectGithub")(function* (request: Request) {
  const auth = yield* Effect.result(WorkOSSession.use((session) => session.requireAuth));
  if (auth._tag === "Failure") return failed(auth.failure, auth.failure._tag === "Unauthorized" ? 401 : 500);
  const url = new URL(request.url);
  const href = yield* Effect.result(GithubAccount.use((account) => account.authorizationUrl({
    userId: auth.success.user.id,
    organizationId: auth.success.organizationId,
    returnTo: getSafeAbsoluteRedirectUrl(url.searchParams.get("returnTo"), url.href),
  })));
  if (href._tag === "Failure") return failed(href.failure, href.failure._tag === "GithubConnectionError" ? 400 : 500);
  return redirect({ href: href.success });
});

export const Route = createFileRoute("/api/github/connect")({
  server: {
    handlers: { GET: ({ request }) => runRoute(request, connect(request)) },
  },
});
