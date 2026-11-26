import { projectApi } from "@autopr/shared/web-api";
import { useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";

/** GET /api/project/$projectId/branch: the project checkout's live branch. */
export interface ProjectSandboxBranchState {
  available: boolean;
  branch: string | null;
  detachedHead: boolean;
  commitSha: string;
  hasChanges: boolean;
  checkedAt: number;
}

export function useProjectSandboxBranchQuery(options: {
  projectId: string;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: ["project", options.projectId, "sandbox-branch"],
    enabled: options.enabled,
    queryFn: () => fetchJson<ProjectSandboxBranchState>(
      projectApi(options.projectId, "/branch"),
      { errorMessage: "Could not read the sandbox branch." },
    ),
    staleTime: 5_000,
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
}
