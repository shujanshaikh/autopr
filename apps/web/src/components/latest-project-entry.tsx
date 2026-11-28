import { api } from "@autopr/backend/convex/_generated/api";
import { useNavigate } from "@tanstack/react-router";
import { useQuery } from "convex/react";
import { ArrowUp } from "lucide-react";
import { useEffect } from "react";

import { EnvironmentPicker } from "#/components/new-thread/environment-picker";
import { NewThreadCanvas } from "#/components/new-thread/new-thread-canvas";
import { ProjectPicker } from "#/components/new-thread/project-picker";
import { useOpenCreateProject, WorkspaceShell } from "#/components/workspace-shell";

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
      <FirstProjectComposer />
    </WorkspaceShell>
  );
}

function FirstProjectComposer() {
  const openCreateProject = useOpenCreateProject();

  return (
    <NewThreadCanvas
      toolbar={(
        <>
          <ProjectPicker projects={[]} onCreateProject={openCreateProject} />
          <EnvironmentPicker runtimeStatus={undefined} isBusy={false} canToggle={false} />
        </>
      )}
    >
      <div className="autopr-chat-composer overflow-hidden rounded-[var(--radius-xl)] border shadow-[0_12px_40px_-24px_rgb(0_0_0/0.45)]">
        <div className="px-4 pt-3.5">
          <textarea
            aria-label="Thread prompt"
            disabled
            rows={2}
            placeholder="Choose a repository, then ask anything…"
            className="w-full resize-none bg-transparent text-[14px] leading-relaxed outline-none placeholder:text-muted-foreground/60 disabled:cursor-not-allowed"
            style={{ minHeight: "52px" }}
          />
        </div>
        <div className="flex justify-end px-2 pb-2 pt-1">
          <button
            type="button"
            disabled
            aria-label="Start thread"
            className="inline-flex size-8 items-center justify-center rounded-[var(--radius-md)] bg-primary text-primary-foreground opacity-30"
          >
            <ArrowUp className="size-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </NewThreadCanvas>
  );
}
