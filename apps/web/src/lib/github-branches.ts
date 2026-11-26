import { useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";

export type GithubBranch = {
  name: string;
  sha: string;
  protected: boolean;
};

export type GithubAppInstallation =
  | { installed: false; installUrl: string; action: "install" | "configure" }
  | { installed: true; installUrl: string; action: "installed" };

/** Branches of a GitHub repository, plus whether the Autopr app is installed on it. */
export function useGithubBranches(repo: { owner: string; name: string } | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ["github", "branches", repo?.owner, repo?.name],
    enabled: enabled && Boolean(repo),
    queryFn: () => fetchJson<{ branches: GithubBranch[]; githubApp?: GithubAppInstallation }>(
      `/api/github/repositories/${encodeURIComponent(repo!.owner)}/${encodeURIComponent(repo!.name)}/branches`,
    ),
  });
}
