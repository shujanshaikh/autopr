import { projectApi } from "@autopr/shared/web-api";
import { type QueryClient, queryOptions, useMutation, usePrefetchQuery, useQuery, useQueryClient } from "@tanstack/react-query";

import type {
  GithubMergeMethod,
  GithubOpenPullRequests,
  GithubPullRequestListItem,
  GithubPullRequestChecksView,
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
  pulls: GithubPullRequestListItem[];
};

export function useProjectPullRequests(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["project", projectId, "pulls", "all"],
    enabled,
    staleTime: 30_000,
    queryFn: () => fetchJson<ProjectPullRequestsResponse>(projectApi(projectId, "/pulls")),
  });
}

export function useProjectOpenPullRequests(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["project", projectId, "pulls", "open"],
    enabled,
    staleTime: 30_000,
    queryFn: () => fetchJson<ProjectPullRequestsResponse & GithubOpenPullRequests>(projectApi(projectId, "/pulls?state=open")),
  });
}

function pullRequestUrl(projectId: string, number: number, view?: "files" | "timeline" | "checks", headSha?: string) {
  const query = new URLSearchParams({ number: String(number) });
  if (view) query.set("view", view);
  if (headSha) query.set("headSha", headSha);
  return projectApi(projectId, `/pulls?${query}`);
}

export function useProjectPullRequest(projectId: string, number: number) {
  return useQuery({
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

export function prefetchProjectPullRequestFiles(queryClient: QueryClient, projectId: string, number: number, headSha: string) {
  void queryClient.prefetchQuery(pullRequestFilesQuery(projectId, number, headSha));
}

export function useProjectPullRequestFiles(projectId: string, number: number, headSha: string) {
  return useQuery(pullRequestFilesQuery(projectId, number, headSha));
}

function pullRequestTimelineQuery(projectId: string, number: number) {
  return queryOptions({
    queryKey: ["project", projectId, "pull", number, "timeline"],
    queryFn: () => fetchJson<{ timeline: GithubPullRequestTimelineItem[] }>(pullRequestUrl(projectId, number, "timeline")),
  });
}

export function usePrefetchProjectPullRequestTimeline(projectId: string, number: number) {
  const queryCache = useQueryClient().getQueryCache();
  const query = pullRequestTimelineQuery(projectId, number);
  const isShown = () => queryCache.find({ queryKey: query.queryKey, type: "active" }) !== undefined;
  usePrefetchQuery({ ...query, retry: (failures) => failures < 3 && isShown() });
}

export function useProjectPullRequestTimeline(projectId: string, number: number) {
  return useQuery(pullRequestTimelineQuery(projectId, number));
}

const hasPendingChecks = (view?: GithubPullRequestChecksView) => view?.checks.some((check) => check.status === "pending") ?? false;

export function useProjectPullRequestChecks(
  projectId: string,
  number?: number,
  headSha?: string,
  enabled = true,
) {
  const queryClient = useQueryClient();
  const queryKey = ["project", projectId, "pull", number, "checks", headSha];
  return useQuery({
    queryKey,
    enabled: enabled && number !== undefined && Boolean(headSha),
    staleTime: 30_000,
    refetchInterval: (query) => hasPendingChecks(query.state.data) ? 30_000 : false,
    queryFn: () => {
      const url = pullRequestUrl(projectId, number!, "checks", headSha!);
      const pending = hasPendingChecks(queryClient.getQueryData(queryKey));
      return fetchJson<GithubPullRequestChecksView>(pending ? `${url}&pending=true` : url);
    },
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
