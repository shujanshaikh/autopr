import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { cachedJsonResponse, runRoute } from "#/lib/api-route-server";
import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken } from "#/lib/github-oauth-server";

const listBranches = Effect.fn("listBranches")(function* (owner: string, repo: string) {
  const token = yield* currentUserGithubToken;
  const branches = yield* GithubApi.use((github) => github.branches(token, owner, repo));
  return yield* cachedJsonResponse({ branches });
});

export const Route = createFileRoute("/api/github/repositories/$owner/$repo/branches")({
  server: {
    handlers: {
      GET: ({ request, params }) => runRoute(request, listBranches(params.owner, params.repo), {
        status: 502,
        code: "GITHUB_BRANCHES_UNAVAILABLE",
        message: "Could not load GitHub branches.",
      }),
    },
  },
});
