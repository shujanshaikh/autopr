import { useQuery } from "@tanstack/react-query";
import { useCallback, useRef } from "react";

import { fetchJson } from "#/lib/fetch-json";
import type { GithubRepositoryChoice } from "#/lib/github-api";

export function useGithubRepositories(enabled = true) {
  const revalidate = useRef(false);
  const query = useQuery({
    queryKey: ["github", "repositories"],
    enabled,
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: () => {
      const cache = revalidate.current ? "no-cache" : undefined;
      revalidate.current = false;
      return fetchJson<{ repositories: GithubRepositoryChoice[] }>(
        "/api/github/repositories",
        cache ? { cache } : undefined,
      );
    },
  });
  const { refetch } = query;
  const refresh = useCallback(() => {
    revalidate.current = true;
    return refetch();
  }, [refetch]);
  return { ...query, refresh };
}
