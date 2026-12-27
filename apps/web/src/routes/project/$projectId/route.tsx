import { api } from "@autopr/backend/convex/_generated/api";
import { createFileRoute, Outlet, useParams } from "@tanstack/react-router";
import { useMutation, useQuery } from "convex/react";
import { useEffect } from "react";

import { PierreDiffWorkerPoolProvider } from "#/components/ai-elements/pierre-diff-view";
import { AuthGate } from "#/components/auth-gate";
import { WorkspaceShell } from "#/components/workspace-shell";
import { useSignedIn } from "#/lib/signed-in";
import { signedInPage } from "#/lib/signed-in-page";

function ProjectLayout() {
  const { projectId } = Route.useParams();
  const { threadId: activeThreadId } = useParams({ strict: false });
  const isAuthenticated = useSignedIn();
  const project = useQuery(api.projects.get, isAuthenticated ? { projectId } : "skip");
  const markProjectOpened = useMutation(api.projects.markOpened);
  const openedProjectId = project?.projectId;

  useEffect(() => {
    if (!openedProjectId) return;

    void markProjectOpened({ projectId: openedProjectId });
  }, [markProjectOpened, openedProjectId]);

  return (
    <AuthGate>
      <WorkspaceShell activeProjectId={project?.projectId ?? projectId} activeThreadId={activeThreadId}>
        <PierreDiffWorkerPoolProvider>
          <Outlet />
        </PierreDiffWorkerPoolProvider>
      </WorkspaceShell>
    </AuthGate>
  );
}

export const Route = createFileRoute("/project/$projectId")({ ...signedInPage, component: ProjectLayout });
