import { useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";
import type { GithubOAuthBranch } from "#/lib/github-api";

type RepositoryRef = { owner: string; name: string };

export type GithubAppInstallation =
  | { installed: false; installUrl: string; action: "install" | "configure" }
  | { installed: true; installUrl: string; action: "installed" };

const repositoryUrl = ({ owner, name }: RepositoryRef) =>
  `/api/github/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

export function useGithubBranches(repo: RepositoryRef | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ["github", "branches", repo?.owner, repo?.name],
    enabled: enabled && Boolean(repo),
    staleTime: 60_000,
    queryFn: () => fetchJson<{ branches: GithubOAuthBranch[] }>(`${repositoryUrl(repo!)}/branches`),
  });
}

export function useGithubInstallation(repo: RepositoryRef | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ["github", "installation", repo?.owner, repo?.name],
    enabled: enabled && Boolean(repo),
    queryFn: () => fetchJson<GithubAppInstallation>(`${repositoryUrl(repo!)}/installation`),
  });
}
