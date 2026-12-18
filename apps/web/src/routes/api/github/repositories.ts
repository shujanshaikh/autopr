import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { cachedJsonResponse, runRoute } from "#/lib/api-route-server";
import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken } from "#/lib/github-oauth-server";

const listRepositories = Effect.gen(function* () {
  const token = yield* currentUserGithubToken;
  const repositories = yield* GithubApi.use((github) => github.repositories(token));
  return yield* cachedJsonResponse({ repositories });
});

export const Route = createFileRoute("/api/github/repositories")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, listRepositories, {
        status: 502,
        code: "GITHUB_REPOSITORIES_UNAVAILABLE",
        message: "Could not load GitHub repositories.",
      }),
    },
  },
});
