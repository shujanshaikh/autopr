import { useQuery } from "@tanstack/react-query";

import type {
  GithubOAuthPullRequest,
  GithubPullRequestActor,
  GithubPullRequestDetail,
  GithubPullRequestFile,
  GithubPullRequestTimelineItem,
  fetchGithubPullRequestChecks,
} from "#/lib/github-api";

import { fetchJson } from "#/lib/fetch-json";

export type ProjectPullRequestState = GithubOAuthPullRequest["state"];
export type ProjectPullRequest = GithubOAuthPullRequest;
export type ProjectPullRequestActor = GithubPullRequestActor;
export type ProjectPullRequestDetail = GithubPullRequestDetail;
export type ProjectPullRequestFile = GithubPullRequestFile;
export type ProjectPullRequestTimelineItem = GithubPullRequestTimelineItem;

export type ProjectPullRequestsResponse = {
  project: {
    projectId: string;
    repoFullName: string;
    githubUrl: string;
  };
  pulls: ProjectPullRequest[];
};

export function useProjectPullRequests(projectId: string) {
  return useQuery({
    queryKey: ["project", projectId, "pulls"],
    staleTime: 30_000,
    queryFn: () => fetchJson<ProjectPullRequestsResponse>(`/api/project/${encodeURIComponent(projectId)}/pulls`),
  });
}

function pullRequestUrl(projectId: string, number: number, view?: "files" | "timeline" | "checks", headSha?: string) {
  const query = new URLSearchParams({ number: String(number) });
  if (view) query.set("view", view);
  if (headSha) query.set("headSha", headSha);
  return `/api/project/${encodeURIComponent(projectId)}/pulls?${query}`;
}

export function useProjectPullRequest(projectId: string, number?: number) {
  return useQuery({
    queryKey: ["project", projectId, "pull", number, "detail"],
    enabled: number !== undefined,
    queryFn: () => fetchJson<{ pullRequest: ProjectPullRequestDetail }>(pullRequestUrl(projectId, number!)),
  });
}

export function useProjectPullRequestFiles(projectId: string, number: number, headSha: string) {
  return useQuery({
    queryKey: ["project", projectId, "pull", number, "files", headSha],
    queryFn: () => fetchJson<{ files: ProjectPullRequestFile[] }>(pullRequestUrl(projectId, number, "files", headSha)),
  });
}

export function useProjectPullRequestTimeline(projectId: string, number?: number, enabled = true) {
  return useQuery({
    queryKey: ["project", projectId, "pull", number, "timeline"],
    enabled: number !== undefined && enabled,
    queryFn: () => fetchJson<{ timeline: ProjectPullRequestTimelineItem[] }>(pullRequestUrl(projectId, number!, "timeline")),
  });
}

export function useProjectPullRequestChecks(projectId: string, number: number, headSha: string) {
  return useQuery({
    queryKey: ["project", projectId, "pull", number, "checks", headSha],
    staleTime: 30_000,
    queryFn: () => fetchJson<Awaited<ReturnType<typeof fetchGithubPullRequestChecks>>>(pullRequestUrl(projectId, number, "checks", headSha)),
  });
}
