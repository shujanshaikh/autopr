import { api } from "@autopr/backend/convex/_generated/api";
import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import { resolveThreadGitActions, type ThreadGitAction } from "@autopr/backend/convex/lib/threadGitActions";
import { useQueryClient } from "@tanstack/react-query";
import { useQuery } from "convex/react";
import { useCallback, useMemo } from "react";

import { threadApi } from "../api/web";
import { useAuth } from "../auth/AuthProvider";
import { createsPullRequest } from "../lib/gitActions";
import { newId } from "../lib/newId";
import { useWebQuery } from "./useWebQuery";

type GitStatusResponse = { status: ThreadGitStatus };

export type GitActionResult = {
  operationId?: string;
  status?: string;
  branch?: string;
  commitSha?: string;
  commitMessage?: string;
  url?: string;
  number?: number;
};

export type GitActionInput = {
  action: Exclude<ThreadGitAction, "view_pr">;
  operationId?: string;
  commitMessage?: string;
  pullRequestTitle?: string;
  pullRequestBody?: string;
  pullRequestDraft?: boolean;
};

/** Prefix of every thread's Git status query in the project. */
export function projectGitStatusKey(projectId: string) {
  return ["git-status", projectId] as const;
}

export function threadGitStatusKey(projectId: string, threadId: string) {
  return [...projectGitStatusKey(projectId), threadId] as const;
}

export function useThreadGitStatus(projectId: string, threadId: string, { enabled = true } = {}) {
  return useWebQuery<GitStatusResponse>(
    threadGitStatusKey(projectId, threadId),
    threadApi(projectId, threadId, "?gitStatus=1&refresh=1"),
    {
      enabled,
      staleTime: 5_000,
      refetchInterval: false,
      retry: false,
    },
  );
}

/**
 * Git status plus the action runner shared by the Git sheets.
 *
 * The runner deliberately does not live in a react-query mutation: the commit
 * sheet dismisses itself the moment an action starts, and a workflow POST stays
 * open for the whole commit/push/PR run. Progress is read back from the
 * `gitOperations` record, which Convex keeps live across screens.
 */
export function useThreadGit(projectId: string, threadId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();
  const thread = useQuery(api.threads.get, { threadId });
  const latestOperation = useQuery(api.threads.getLatestGitOperation, { threadId });
  const operationRunning = latestOperation?.status === "running";
  const statusKey = threadGitStatusKey(projectId, threadId);
  const statusQuery = useThreadGitStatus(projectId, threadId);

  const status = statusQuery.data?.status;
  const resolution = useMemo(() => resolveThreadGitActions(status), [status]);
  const agentRunning = Boolean(thread?.isLive);
  const busy = operationRunning || agentRunning;
  const blockedReason = agentRunning
    ? "Wait for the agent to finish before committing or changing this branch."
    : operationRunning
      ? "A Git operation is already running."
      : undefined;

  const run = useCallback(async (input: GitActionInput): Promise<GitActionResult> => {
    const operationId = input.operationId ?? newId();
    const usesPullRequestEndpoint = createsPullRequest(input.action)
      && (input.pullRequestTitle || input.pullRequestBody || input.pullRequestDraft !== undefined);
    const path = threadApi(projectId, threadId, usesPullRequestEndpoint ? "/pull-request" : "");
    const body = JSON.stringify({
      action: input.action,
      operationId,
      ...(usesPullRequestEndpoint
        ? {
            ...(input.pullRequestTitle ? { title: input.pullRequestTitle } : {}),
            ...(input.pullRequestBody ? { body: input.pullRequestBody } : {}),
            ...(input.pullRequestDraft === undefined ? {} : { draft: input.pullRequestDraft }),
          }
        : input.commitMessage ? { commitMessage: input.commitMessage } : {}),
    });

    try {
      return await authedRequest<GitActionResult>(path, { method: "POST", body, timeoutMs: null });
    } finally {
      // Invalidate through the app-scoped client so the refresh still happens
      // when the screen that started the action has already been dismissed.
      await queryClient.invalidateQueries({ queryKey: statusKey }).catch(() => undefined);
    }
  }, [authedRequest, projectId, queryClient, statusKey, threadId]);

  const { refetch: refetchStatus } = statusQuery;
  const refresh = useCallback(async () => {
    await refetchStatus();
  }, [refetchStatus]);

  return {
    status,
    resolution,
    latestOperation,
    thread,
    busy,
    blockedReason,
    operationRunning,
    isLoading: statusQuery.isLoading,
    error: statusQuery.error,
    run,
    refresh,
  };
}
