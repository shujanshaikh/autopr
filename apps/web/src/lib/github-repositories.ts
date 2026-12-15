import { queryOptions, useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";
import type { GithubRepositoryChoice } from "#/lib/github-api";

export const githubRepositoriesOptions = queryOptions({
  queryKey: ["github", "repositories"],
  retry: false,
  staleTime: 5 * 60_000,
  gcTime: Infinity,
  queryFn: () => fetchJson<{ repositories: GithubRepositoryChoice[] }>("/api/github/repositories"),
});

export function useGithubRepositories() {
  return useQuery(githubRepositoriesOptions);
}
