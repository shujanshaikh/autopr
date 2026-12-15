import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { githubBranchesOptions } from "#/lib/github-branches";
import { githubRepositoriesOptions } from "#/lib/github-repositories";

export function usePrefetchGithubPickers(project: { repoOwner: string; repoName: string } | undefined, enabled: boolean) {
  const queryClient = useQueryClient();
  const owner = project?.repoOwner;
  const name = project?.repoName;

  useEffect(() => {
    if (enabled) void queryClient.prefetchQuery(githubRepositoriesOptions);
  }, [enabled, queryClient]);

  useEffect(() => {
    if (enabled && owner && name) void queryClient.prefetchQuery(githubBranchesOptions({ owner, name }));
  }, [enabled, name, owner, queryClient]);
}
