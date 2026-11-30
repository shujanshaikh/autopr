import { createFileRoute } from "@tanstack/react-router";
import { Effect, Option } from "effect";

import { runRoute } from "#/lib/api-route-server";
import { disconnectGithubAppUser, githubAppUserStatus } from "#/lib/github-app-user-server";
import { GithubApp } from "#/lib/github-oauth-server";
import { WorkOSSession } from "#/lib/workos-session";

const userId = WorkOSSession.use((session) => session.requireAuth).pipe(Effect.map((auth) => auth.user.id));

const status = Effect.gen(function* () {
  const [account, installUrl] = yield* Effect.all([
    Effect.flatMap(userId, githubAppUserStatus),
    GithubApp.use((app) => app.installUrl).pipe(Effect.option),
  ], { concurrency: "unbounded" });
  return { ...account, installUrl: Option.getOrUndefined(installUrl) };
});

export const Route = createFileRoute("/api/github/account")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, status.pipe(Effect.map((body) => Response.json(body))), {
        status: 500,
        code: "GITHUB_ACCOUNT_STATUS_FAILED",
        message: "Could not load your GitHub authorization.",
      }),
      DELETE: ({ request }) => runRoute(request, userId.pipe(Effect.flatMap(disconnectGithubAppUser), Effect.as(Response.json({ connected: false }))), {
        status: 500,
        code: "GITHUB_ACCOUNT_DISCONNECT_FAILED",
        message: "Could not remove your GitHub authorization.",
      }),
    },
  },
});
