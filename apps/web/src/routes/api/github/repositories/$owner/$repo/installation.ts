import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { runRoute } from "#/lib/api-route-server";
import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken, GithubApp } from "#/lib/github-oauth-server";

const installationStatus = Effect.fn("installationStatus")(function* (owner: string, repo: string) {
  const token = yield* currentUserGithubToken;
  const [githubApp] = yield* Effect.all([
    GithubApp.use((app) => app.installationStatus(owner, repo)),
    GithubApi.use((github) => github.repository(token, owner, repo)),
  ], { concurrency: "unbounded" });
  return Response.json(githubApp);
});

export const Route = createFileRoute("/api/github/repositories/$owner/$repo/installation")({
  server: {
    handlers: {
      GET: ({ request, params }) => runRoute(request, installationStatus(params.owner, params.repo), {
        status: 502,
        code: "GITHUB_INSTALLATION_UNAVAILABLE",
        message: "Could not check the Autopr GitHub App's access.",
      }),
    },
  },
});
