import { useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";
import type { GithubRepositoryChoice } from "#/lib/github-api";

export function useGithubRepositories(enabled = true) {
  return useQuery({
    queryKey: ["github", "repositories"],
    enabled,
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: () => fetchJson<{ repositories: GithubRepositoryChoice[] }>("/api/github/repositories"),
  });
}
