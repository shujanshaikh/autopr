import { api } from "@autopr/backend/convex/_generated/api";
import { useNavigate } from "@tanstack/react-router";
import { useQuery } from "convex/react";
import { useEffect } from "react";

import { NewRepositoryComposer } from "#/components/new-thread/new-repository-composer";
import { WorkspaceShell } from "#/components/workspace-shell";

export function LatestProjectEntry() {
  const navigate = useNavigate();
  const latestProject = useQuery(api.projects.latest, {});

  useEffect(() => {
    if (!latestProject) return;

    navigate({
      to: "/project/$projectId",
      params: { projectId: latestProject.projectId },
      search: true,
      replace: true,
    });
  }, [latestProject, navigate]);

  if (latestProject === undefined || latestProject) {
    return null;
  }

  return (
    <WorkspaceShell>
      <NewRepositoryComposer />
    </WorkspaceShell>
  );
}
