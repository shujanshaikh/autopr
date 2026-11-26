import { useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";
import { isRecord } from "#/lib/is-record";

export interface ProjectSandboxBranchState {
  available: boolean;
  branch: string | null;
  detachedHead: boolean;
  commitSha: string;
  hasChanges: boolean;
  checkedAt: number;
}

export function parseProjectSandboxBranchResponse(value: unknown): ProjectSandboxBranchState {
  if (
    !isRecord(value) ||
    typeof value.available !== "boolean" ||
    typeof value.detachedHead !== "boolean" ||
    typeof value.commitSha !== "string" ||
    typeof value.hasChanges !== "boolean" ||
    typeof value.checkedAt !== "number" ||
    (value.branch !== null && typeof value.branch !== "string")
  ) {
    throw new Error(
      isRecord(value) && typeof value.error === "string"
        ? value.error
        : "Could not read the sandbox branch.",
    );
  }

  return {
    available: value.available,
    branch: value.branch,
    detachedHead: value.detachedHead,
    commitSha: value.commitSha,
    hasChanges: value.hasChanges,
    checkedAt: value.checkedAt,
  };
}

export function projectSandboxBranchQueryKey(projectId: string) {
  return ["project", projectId, "sandbox-branch"] as const;
}

export function useProjectSandboxBranchQuery(options: {
  projectId: string;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: projectSandboxBranchQueryKey(options.projectId),
    enabled: options.enabled,
    queryFn: async (): Promise<ProjectSandboxBranchState> => {
      const body = await fetchJson<unknown>(
        `/api/project/${encodeURIComponent(options.projectId)}/branch`,
        { errorMessage: "Could not read the sandbox branch." },
      );
      return parseProjectSandboxBranchResponse(body);
    },
    staleTime: 5_000,
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
}
