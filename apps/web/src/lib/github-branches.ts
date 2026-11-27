import { useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";
import type { GithubOAuthBranch } from "#/lib/github-api";

export type GithubAppInstallation =
  | { installed: false; installUrl: string; action: "install" | "configure" }
  | { installed: true; installUrl: string; action: "installed" };

export function useGithubBranches(repo: { owner: string; name: string } | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ["github", "branches", repo?.owner, repo?.name],
    enabled: enabled && Boolean(repo),
    queryFn: () => fetchJson<{ branches: GithubOAuthBranch[]; githubApp?: GithubAppInstallation }>(
      `/api/github/repositories/${encodeURIComponent(repo!.owner)}/${encodeURIComponent(repo!.name)}/branches`,
    ),
  });
}
