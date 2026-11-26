import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import { useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";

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

/** Live Git status for a thread, seeded from the status Convex last persisted. */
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
        `/api/project/${encodeURIComponent(options.projectId)}/thread/${encodeURIComponent(options.threadId)}?gitStatus=1&refresh=1`,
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
