import { threadApi } from "@autopr/shared/web-api";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import { fetchJson } from "#/lib/fetch-json";
import type { ThreadFileContent, ThreadFiles, ThreadFilesRead } from "#/lib/thread-files-server";
import { useThreadRead } from "#/lib/thread-git-status-query";

type ThreadFilesOptions = {
  projectId: string;
  threadId: string;
  active: boolean;
  changeKey: string;
};

const filesApi = (projectId: string, threadId: string, search: Record<string, string> = {}) => {
  const query = new URLSearchParams(search).toString();
  return threadApi(projectId, threadId, query ? `/files?${query}` : "/files");
};

export function useThreadFiles({ projectId, threadId, active, changeKey }: ThreadFilesOptions) {
  return useThreadRead<ThreadFiles & { hash: string }>({
    queryKey: ["thread", projectId, threadId, "files"],
    enabled: active,
    watching: active,
    autoRefresh: true,
    changeKey,
    read: async (previous) => {
      const read = await fetchJson<ThreadFilesRead>(
        filesApi(projectId, threadId, previous ? { since: previous.hash } : {}),
        { errorMessage: "Could not read the project files." },
      );
      return read.unchanged ? previous! : read;
    },
  });
}

export function useThreadFile({ projectId, threadId, active, changeKey, path }: ThreadFilesOptions & { path: string }) {
  return useThreadRead<ThreadFileContent>({
    queryKey: ["thread", projectId, threadId, "file", path],
    enabled: active,
    watching: active,
    autoRefresh: true,
    changeKey,
    read: () => fetchJson<ThreadFileContent>(
      filesApi(projectId, threadId, { path }),
      { errorMessage: "Could not open the file." },
    ),
  });
}

const DIRECTORY_STALE_MS = 30_000;

export function useReadThreadDirectory(projectId: string, threadId: string) {
  const queryClient = useQueryClient();
  return useMemo(() => {
    const queryKey = ["thread", projectId, threadId, "directory"];
    return {
      read: (directory: string) => queryClient.fetchQuery({
        queryKey: [...queryKey, directory],
        queryFn: () => fetchJson<string[]>(
          filesApi(projectId, threadId, { directory }),
          { errorMessage: "Could not open the folder." },
        ),
        staleTime: DIRECTORY_STALE_MS,
      }),
      forget: () => {
        queryClient.removeQueries({ queryKey });
        void queryClient.invalidateQueries({ queryKey: ["thread", projectId, threadId, "file"] });
      },
    };
  }, [projectId, queryClient, threadId]);
}
