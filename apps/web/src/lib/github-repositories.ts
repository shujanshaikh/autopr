import { useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";
import type { GithubOAuthRepository } from "#/lib/github-api";

export function useGithubRepositories(enabled: boolean) {
  return useQuery({
    queryKey: ["github", "repositories"],
    enabled,
    retry: false,
    queryFn: () => fetchJson<{ repositories: GithubOAuthRepository[] }>("/api/github/repositories"),
  });
}
