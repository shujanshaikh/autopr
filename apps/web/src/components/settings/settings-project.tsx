import { api } from "@autopr/backend/convex/_generated/api";
import { useMutation, useQuery } from "convex/react";
import { ArrowLeft, Loader } from "@autopr/ui/components/icons";

import { ProjectAgentSettingsForm } from "#/components/project-agent-settings";
import { ENVIRONMENT_DESCRIPTION, SandboxEnvironmentView } from "#/components/thread/sandbox-environment-view";
import { useModelProviders } from "#/lib/model-providers";
import { useSignedIn } from "#/lib/signed-in";

export function SettingsProject({ projectId, onBack }: { projectId: string; onBack: () => void }) {
  const isAuthenticated = useSignedIn();
  const project = useQuery(api.projects.get, { projectId });
  const { modelOptions } = useModelProviders(isAuthenticated);
  const scorecards = useQuery(api.agentMetrics.scorecards, {});
  const updateSettings = useMutation(api.projects.updateAgentSettings);

  return (
    <div className="flex flex-col gap-8">
      <div className="min-w-0">
        <button
          type="button"
          onClick={onBack}
          className="-ml-2 inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          All projects
        </button>
        {project ? <h2 className="mt-3 truncate font-mono text-[13px] font-medium text-foreground">{project.repoFullName}</h2> : null}
      </div>

      {project === undefined ? (
        <div className="flex min-h-28 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader className="size-4 animate-spin" aria-hidden="true" />
          Loading project
        </div>
      ) : project === null ? (
        <p className="text-sm text-muted-foreground">Project not found.</p>
      ) : (
        <>
          <section aria-label="New threads" className="flex flex-col gap-4">
            <div>
              <h2 className="text-[15px] font-medium text-foreground">New threads</h2>
              <p className="mt-0.5 text-xs leading-5 text-muted-foreground">Defaults for new threads. Existing threads keep their settings.</p>
            </div>
            <ProjectAgentSettingsForm
              key={projectId}
              settings={project.agentSettings}
              models={modelOptions}
              scorecards={scorecards}
              onSave={async (settings) => {
                await updateSettings({ projectId, settings });
              }}
            />
          </section>

          <section aria-label="Environment variables" className="flex flex-col gap-4">
            <div>
              <h2 className="text-[15px] font-medium text-foreground">Environment variables</h2>
              <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{ENVIRONMENT_DESCRIPTION}</p>
            </div>
            <div className="overflow-hidden rounded-lg border border-border/70 bg-card/40">
              <SandboxEnvironmentView key={projectId} projectId={projectId} header={null} />
            </div>
          </section>
        </>
      )}
    </div>
  );
}
