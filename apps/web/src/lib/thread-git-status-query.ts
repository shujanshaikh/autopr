import { countPatchLines, type ThreadDiffEntry } from "@autopr/shared/thread-diff";
import { threadApi } from "@autopr/shared/web-api";
import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import { useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";
import { stringHash } from "#/lib/thread-diff";
import { fetchThreadBranchDiff } from "#/lib/thread-git-diff";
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

const branchDiffEntries = (files: ThreadGitFileDiff[]) => files.map((diff): ThreadDiffEntry => ({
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

export function useThreadBranchDiffEntries(options: {
  projectId: string;
  threadId: string;
  invalidatedAt?: number;
  enabled: boolean;
}) {
  const { projectId, threadId } = options;
  const { data, isLoading } = useQuery({
    queryKey: ["thread", projectId, threadId, "branch-diff", options.invalidatedAt ?? 0],
    enabled: options.enabled,
    queryFn: () => fetchThreadBranchDiff({ projectId, threadId }),
    select: branchDiffEntries,
    placeholderData: (previous, previousQuery) => previousQuery?.queryKey[2] === threadId ? previous : undefined,
    staleTime: 10_000,
    retry: false,
    refetchOnWindowFocus: true,
  });
  return { entries: data, loading: isLoading };
}
