import { createFileRoute, redirect } from "@tanstack/react-router";
import { Effect } from "effect";

import { runRoute } from "#/lib/api-route-server";
import { completeGithubAppUserAuthorization } from "#/lib/github-app-user-server";
import { WorkOSSession } from "#/lib/workos-session";

const withOutcome = (target: string, outcome: "authorized" | "failed") => {
  const url = new URL(target);
  url.searchParams.set("github", outcome);
  return redirect({ href: url.toString() });
};

const callback = Effect.fn("githubAppUserCallback")(function* (request: Request) {
  const url = new URL(request.url);
  const settings = new URL("/dashboard?settings=general", request.url).toString();
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return withOutcome(settings, "failed");
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const redirectUri = new URL("/api/github/authorize/callback", request.url).toString();
  return yield* completeGithubAppUserAuthorization(auth.user, { code, state, redirectUri }).pipe(
    Effect.map(({ returnTo }) => withOutcome(returnTo, "authorized")),
    Effect.catchTag("GithubConnectionError", (error) =>
      Effect.as(Effect.logWarning("GitHub App user authorization failed", error), withOutcome(settings, "failed"))),
  );
});

export const Route = createFileRoute("/api/github/authorize/callback")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, callback(request), {
        status: 500,
        code: "GITHUB_AUTHORIZE_FAILED",
        message: "Could not finish GitHub authorization.",
      }),
    },
  },
});
