import { queryOptions, useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";
import type { GithubOAuthBranch } from "#/lib/github-api";

type RepositoryRef = { owner: string; name: string };

export type GithubAppInstallation =
  | { installed: false; installUrl: string; action: "install" | "configure" }
  | { installed: true; installUrl: string; action: "installed" };

const repositoryUrl = (repo: RepositoryRef | undefined) =>
  `/api/github/repositories/${encodeURIComponent(repo?.owner ?? "")}/${encodeURIComponent(repo?.name ?? "")}`;

export function githubBranchesOptions(repo: RepositoryRef | undefined) {
  return queryOptions({
    queryKey: ["github", "branches", repo?.owner, repo?.name],
    gcTime: Infinity,
    queryFn: () => fetchJson<{ branches: GithubOAuthBranch[] }>(`${repositoryUrl(repo)}/branches`),
  });
}

export function useGithubBranches(repo: RepositoryRef | undefined, enabled: boolean) {
  return useQuery({ ...githubBranchesOptions(repo), enabled: enabled && Boolean(repo) });
}

export function useGithubInstallation(repo: RepositoryRef | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ["github", "installation", repo?.owner, repo?.name],
    enabled: enabled && Boolean(repo),
    queryFn: () => fetchJson<GithubAppInstallation>(`${repositoryUrl(repo)}/installation`),
  });
}
