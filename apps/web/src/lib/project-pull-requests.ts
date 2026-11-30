import { projectApi } from "@autopr/shared/web-api";
import { type QueryClient, queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type {
  GithubMergeMethod,
  GithubOAuthPullRequest,
  GithubPullRequestChecks,
  GithubPullRequestDetail,
  GithubPullRequestFile,
  GithubPullRequestTimelineItem,
} from "#/lib/github-api";

import { fetchJson } from "#/lib/fetch-json";

export type ProjectPullRequestsResponse = {
  project: {
    projectId: string;
    repoFullName: string;
    githubUrl: string;
  };
  pulls: GithubOAuthPullRequest[];
};

export function useProjectPullRequests(projectId: string) {
  return useQuery({
    queryKey: ["project", projectId, "pulls"],
    staleTime: 30_000,
    queryFn: () => fetchJson<ProjectPullRequestsResponse>(projectApi(projectId, "/pulls")),
  });
}

function pullRequestUrl(projectId: string, number: number, view?: "files" | "timeline" | "checks", headSha?: string) {
  const query = new URLSearchParams({ number: String(number) });
  if (view) query.set("view", view);
  if (headSha) query.set("headSha", headSha);
  return projectApi(projectId, `/pulls?${query}`);
}

function pullRequestDetailQuery(projectId: string, number: number) {
  return queryOptions({
    queryKey: ["project", projectId, "pull", number, "detail"],
    queryFn: () => fetchJson<{ pullRequest: GithubPullRequestDetail }>(pullRequestUrl(projectId, number)),
  });
}

function pullRequestFilesQuery(projectId: string, number: number, headSha: string) {
  return queryOptions({
    queryKey: ["project", projectId, "pull", number, "files", headSha],
    queryFn: () => fetchJson<{ files: GithubPullRequestFile[] }>(pullRequestUrl(projectId, number, "files", headSha)),
  });
}

export function prefetchProjectPullRequest(queryClient: QueryClient, projectId: string, number: number) {
  void queryClient.prefetchQuery(pullRequestDetailQuery(projectId, number));
}

export function prefetchProjectPullRequestFiles(queryClient: QueryClient, projectId: string, number: number, headSha: string) {
  void queryClient.prefetchQuery(pullRequestFilesQuery(projectId, number, headSha));
}

export function useProjectPullRequest(projectId: string, number?: number) {
  return useQuery({
    ...pullRequestDetailQuery(projectId, number ?? 0),
    enabled: number !== undefined,
  });
}

export function useProjectPullRequestFiles(projectId: string, number: number, headSha: string) {
  return useQuery(pullRequestFilesQuery(projectId, number, headSha));
}

export function useProjectPullRequestTimeline(projectId: string, number?: number, enabled = true) {
  return useQuery({
    queryKey: ["project", projectId, "pull", number, "timeline"],
    enabled: number !== undefined && enabled,
    queryFn: () => fetchJson<{ timeline: GithubPullRequestTimelineItem[] }>(pullRequestUrl(projectId, number!, "timeline")),
  });
}

export function useProjectPullRequestChecks(
  projectId: string,
  number?: number,
  headSha?: string,
  enabled = true,
) {
  return useQuery({
    queryKey: ["project", projectId, "pull", number, "checks", headSha],
    enabled: enabled && number !== undefined && Boolean(headSha),
    staleTime: 30_000,
    refetchInterval: (query) => query.state.data?.checks.some((check) => check.status === "pending") ? 30_000 : false,
    queryFn: () => fetchJson<GithubPullRequestChecks>(pullRequestUrl(projectId, number!, "checks", headSha!)),
  });
}

export function useMergePullRequest(projectId: string, number: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ method, headSha }: { method: GithubMergeMethod; headSha: string }) =>
      fetchJson<{ merged: true; sha: string }>(projectApi(projectId, "/pulls"), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ number, method, headSha }),
        errorMessage: "Could not merge the pull request.",
      }),
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: ["project", projectId, "pulls"] }),
      queryClient.invalidateQueries({ queryKey: ["project", projectId, "pull", number] }),
    ]),
  });
}
