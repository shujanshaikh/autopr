import { countPatchLines, encodeThreadDiffScope, type ThreadDiffEntry, type ThreadDiffScope } from "@autopr/shared/thread-diff";
import { threadApi } from "@autopr/shared/web-api";
import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { fetchJson } from "#/lib/fetch-json";
import { stringHash } from "#/lib/thread-diff";
import { fetchThreadDiff } from "#/lib/thread-git-diff";
import type { ThreadGitFileDiff } from "#/lib/thread-git-status-server";

export function threadGitStatusQueryKey(projectId: string, threadId: string) {
  return ["thread", projectId, threadId, "git-status"] as const;
}

export function resolveThreadBranchLabel(options: {
  status?: ThreadGitStatus;
  expectedBranch?: string;
  invalidatedAt?: number;
  readFailed?: boolean;
}) {
  const verifiedBranch = options.status?.detachedHead
    ? `detached@${options.status.localHeadSha?.slice(0, 7) ?? "HEAD"}`
    : options.status?.currentBranch;
  const statusIsOutdated = options.invalidatedAt !== undefined
    && options.invalidatedAt > (options.status?.checkedAt ?? 0);

  return statusIsOutdated && options.expectedBranch && !options.readFailed
    ? options.expectedBranch
    : verifiedBranch;
}

export function useThreadGitStatus(options: {
  projectId: string;
  threadId: string;
  thread?: { gitStatus?: ThreadGitStatus; gitStatusInvalidatedAt?: number } | null;
  enabled: boolean;
}) {
  const persistedStatus = options.thread?.gitStatus;
  const invalidatedAt = options.thread?.gitStatusInvalidatedAt;
  const persistedStatusIsOutdated = invalidatedAt !== undefined
    && invalidatedAt > (persistedStatus?.checkedAt ?? 0);

  return useQuery({
    queryKey: [
      ...threadGitStatusQueryKey(options.projectId, options.threadId),
      invalidatedAt ?? 0,
    ],
    enabled: options.enabled,
    queryFn: async () => {
      const body = await fetchJson<{ status?: ThreadGitStatus }>(
        threadApi(options.projectId, options.threadId, "?gitStatus=1"),
        { errorMessage: "Could not refresh Git status." },
      );
      if (!body.status) throw new Error("Could not refresh Git status.");
      return body.status;
    },
    initialData: persistedStatus,
    initialDataUpdatedAt: persistedStatusIsOutdated ? 0 : persistedStatus?.checkedAt,
    staleTime: 10_000,
    retry: false,
    refetchOnWindowFocus: true,
  });
}

const diffEntries = (files: ThreadGitFileDiff[]) => files.map((diff): ThreadDiffEntry => ({
  id: `branch:${diff.file}:${stringHash(diff.patch).toString(36)}`,
  messageId: "branch",
  partIndex: -1,
  turn: 1,
  tool: "edit",
  file: diff.file,
  patch: diff.patch,
  ...countPatchLines(diff.patch),
  status: diff.status,
  diff: { renderer: "pierre", patch: diff.patch, patchOmitted: diff.patchOmitted, status: diff.status },
}));

const withEntries = <Diff extends { files: ThreadGitFileDiff[] }>(diff: Diff) => ({ ...diff, entries: diffEntries(diff.files) });

const REFRESH_DEBOUNCE_MS = 500;

export function useThreadDiff(options: {
  projectId: string;
  threadId: string;
  scope: ThreadDiffScope;
  enabled: boolean;
  watching: boolean;
  autoRefresh: boolean;
  changeKey: string;
}) {
  const { projectId, threadId, scope, enabled, watching, autoRefresh, changeKey } = options;
  const [attemptedKey, setAttemptedKey] = useState<string>();
  const query = useQuery({
    queryKey: ["thread", projectId, threadId, "diff", encodeThreadDiffScope(scope)],
    enabled,
    queryFn: async () => {
      setAttemptedKey(changeKey);
      return { ...await fetchThreadDiff({ projectId, threadId, scope }), changeKey };
    },
    select: withEntries,
    staleTime: Infinity,
    retry: 1,
  });

  const outdated = query.data !== undefined && query.data.changeKey !== changeKey;
  const failedThisChange = query.isError && attemptedKey === changeKey;
  const needsRefresh = (query.data === undefined ? query.isError : outdated) && !failedThisChange;
  const { refetch, isFetching } = query;
  useEffect(() => {
    if (!enabled || !watching || !autoRefresh || !needsRefresh || isFetching) return;
    const timer = window.setTimeout(() => void refetch(), REFRESH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [autoRefresh, changeKey, enabled, isFetching, needsRefresh, refetch, watching]);

  return {
    diff: query.data,
    pending: query.isLoading,
    refreshing: isFetching && !query.isLoading,
    error: query.error ?? undefined,
    outdated,
    refresh: () => void refetch(),
  };
}

export type ThreadDiffState = ReturnType<typeof useThreadDiff>;
