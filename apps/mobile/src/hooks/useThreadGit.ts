import { api } from "@autopr/backend/convex/_generated/api";
import { resolveThreadGitActions, type ThreadGitAction } from "@autopr/backend/convex/lib/threadGitActions";
import { useQueryClient } from "@tanstack/react-query";
import { useQuery } from "convex/react";
import { useCallback, useMemo } from "react";

import { threadApi } from "@autopr/shared/web-api";
import { WebApi } from "../api/WebApi";
import { GitActionResult, GitStatusResponse } from "../api/schemas";
import { newId } from "../lib/newId";
import { useAppRuntime } from "../runtime";
import { useWebQuery } from "./useWebQuery";

type GitActionInput = {
  action: Exclude<ThreadGitAction, "view_pr">;
  operationId?: string;
  commitMessage?: string;
};

/** Prefix of every thread's Git status query in the project. */
export function projectGitStatusKey(projectId: string) {
  return ["git-status", projectId] as const;
}

export function threadGitStatusKey(projectId: string, threadId: string) {
  return [...projectGitStatusKey(projectId), threadId] as const;
}

export function useThreadGitStatus(projectId: string, threadId: string, { enabled = true } = {}) {
  return useWebQuery(
    threadGitStatusKey(projectId, threadId),
    threadApi(projectId, threadId, "?gitStatus=1"),
    GitStatusResponse,
    {
      enabled,
      staleTime: 5_000,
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
  const runtime = useAppRuntime();
  const queryClient = useQueryClient();
  const thread = useQuery(api.threads.get, { threadId });
  const latestOperation = useQuery(api.threads.getLatestGitOperation, { threadId });
  const operationRunning = latestOperation?.status === "running";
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
    const body = {
      action: input.action,
      operationId: input.operationId ?? newId(),
      ...(input.commitMessage ? { commitMessage: input.commitMessage } : {}),
    };

    try {
      // The workflow POST stays open for the whole commit/push/PR run.
      return await runtime.runPromise(WebApi.use((api) =>
        api.post(threadApi(projectId, threadId), body, GitActionResult, { timeout: null })));
    } finally {
      // Invalidate through the app-scoped client so the refresh still happens
      // when the screen that started the action has already been dismissed.
      await queryClient.invalidateQueries({ queryKey: threadGitStatusKey(projectId, threadId) });
    }
  }, [projectId, queryClient, runtime, threadId]);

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
    refresh: statusQuery.refetch,
  };
}
