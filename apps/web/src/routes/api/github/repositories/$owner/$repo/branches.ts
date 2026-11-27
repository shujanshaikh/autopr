import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { runRoute } from "#/lib/api-route-server";
import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken, GithubApp } from "#/lib/github-oauth-server";

/** A repository's branches and whether the Autopr GitHub App can write to it. */
const listBranches = Effect.fn("listBranches")(function* (owner: string, repo: string) {
  const token = yield* currentUserGithubToken;
  const [branches, githubApp] = yield* Effect.all([
    GithubApi.use((github) => github.branches(token, owner, repo)),
    GithubApp.use((app) => app.installationStatus(owner, repo)),
  ], { concurrency: "unbounded" });
  return Response.json({ branches, githubApp });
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
