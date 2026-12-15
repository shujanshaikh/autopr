import { api } from "@autopr/backend/convex/_generated/api";
import { mostRecentProject } from "@autopr/backend/convex/lib/projectRecency";
import { SidebarInset, SidebarProvider } from "@autopr/ui/components/sidebar";
import { TooltipProvider } from "@autopr/ui/components/tooltip";
import { useNavigate, useRouterState, useSearch } from "@tanstack/react-router";
import { useAction, useConvexAuth, useQuery } from "convex/react";
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  use,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { DeleteDialog } from "#/components/dashboard/delete-dialog";
import { NewRepositoryComposer } from "#/components/new-thread/new-repository-composer";
import {
  RepositoryDraftContext,
  type RepositoryDraft,
  type RepositoryDraftControls,
} from "#/components/new-thread/repository-draft";
import { DEFAULT_SETTINGS_TAB, isSettingsTab, type SettingsTab } from "#/components/settings/settings-tab";
import { SidebarResizeHandle, sidebarWidthValue, useSidebarWidth } from "#/components/sidebar-resize-handle";
import { ThreadTabs } from "#/components/thread-tabs";
import { WorkspaceSidebar } from "#/components/workspace-sidebar";
import type { GithubRepositoryChoice } from "#/lib/github-api";
import { useGithubBranches } from "#/lib/github-branches";
import { useGithubRepositories } from "#/lib/github-repositories";
import { useLiveSidebarThreads } from "#/lib/sidebar-threads";
import { useKeepThreadsWarm } from "#/lib/thread-messages-query";

const SettingsDialog = lazy(() =>
  import("#/components/settings/settings-workspace").then((module) => ({ default: module.SettingsDialog })),
);

const DeleteProjectContext = createContext<(projectId: string) => void>(() => undefined);

export function useDeleteProject() {
  return use(DeleteProjectContext);
}

export function WorkspaceShell({
  activeProjectId,
  activeThreadId,
  children,
}: {
  activeProjectId?: string;
  activeThreadId?: string;
  children?: ReactNode;
}) {
  const navigate = useNavigate();
  const settingsParam = useSearch({ strict: false, select: (search): unknown => Reflect.get(search, "settings") });
  const settingsTab = isSettingsTab(settingsParam) ? settingsParam : undefined;
  const [settingsUsed, setSettingsUsed] = useState(Boolean(settingsTab));
  if (settingsTab && !settingsUsed) setSettingsUsed(true);
  const { isAuthenticated } = useConvexAuth();
  const projects = useQuery(api.projects.list, isAuthenticated ? {} : "skip");
  const threads = useLiveSidebarThreads();
  useKeepThreadsWarm(useMemo(() => threads?.map((thread) => thread.threadId), [threads]));
  const newThreadProject = projects?.find((project) => project.projectId === activeProjectId) ?? mostRecentProject(projects ?? []);
  useGithubBranches(newThreadProject && { owner: newThreadProject.repoOwner, name: newThreadProject.repoName }, isAuthenticated);
  useGithubRepositories();
  const removeProjectWithSandbox = useAction(api.projectActions.removeWithSandbox);
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [draft, setDraft] = useState<RepositoryDraft & { pathname?: string }>({});
  if (draft.pathname !== undefined && draft.pathname !== pathname) {
    setDraft({ ...draft, pathname: undefined });
  }
  const draftOpen = draft.pathname === pathname;
  const [projectIdToDelete, setProjectIdToDelete] = useState<string | undefined>();
  const [isDeletingProject, setIsDeletingProject] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>();
  const addRepository = useCallback((repository?: GithubRepositoryChoice) => {
    setDraft((current) => ({ ...current, repository, pathname }));
  }, [pathname]);
  const closeDraft = useCallback(() => {
    setDraft((current) => ({ ...current, pathname: undefined }));
  }, []);
  const repositoryDraft = useMemo<RepositoryDraftControls>(() => ({
    repository: draft.repository,
    addRepository,
    closeDraft,
  }), [addRepository, closeDraft, draft.repository]);

  const projectToDelete = useMemo(
    () => projects?.find((p) => p.projectId === projectIdToDelete),
    [projectIdToDelete, projects],
  );

  async function deleteProject() {
    if (!projectToDelete) return;

    setIsDeletingProject(true);
    setDeleteError(undefined);

    try {
      await removeProjectWithSandbox({ projectId: projectToDelete.projectId });
      setProjectIdToDelete(undefined);
      if (projectToDelete.projectId === activeProjectId) {
        const nextProject = mostRecentProject(
          projects?.filter((p) => p.projectId !== projectToDelete.projectId) ?? [],
        );
        void navigate(
          nextProject
            ? { to: "/project/$projectId", params: { projectId: nextProject.projectId }, replace: true }
            : { to: "/dashboard", replace: true },
        );
      }
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "Could not delete the project.");
    } finally {
      setIsDeletingProject(false);
    }
  }

  const selectSettingsTab = useCallback((tab: SettingsTab | undefined) => {
    void navigate({
      to: ".",
      search: (prev) => ({ ...prev, settings: tab, ...(tab ? {} : { drive: undefined }) }),
      replace: true,
    });
  }, [navigate]);
  const openSettings = useCallback((tab?: SettingsTab) => selectSettingsTab(tab ?? DEFAULT_SETTINGS_TAB), [selectSettingsTab]);
  const closeSettings = useCallback(() => selectSettingsTab(undefined), [selectSettingsTab]);

  const [sidebarWidth, setSidebarWidth] = useSidebarWidth();

  return (
    <TooltipProvider>
      <SidebarProvider
        className="project-shell h-dvh max-h-dvh overflow-hidden"
        style={{ "--sidebar-width": sidebarWidthValue(sidebarWidth) } as CSSProperties}
      >
        <WorkspaceSidebar
          projects={projects}
          threads={threads}
          activeProjectId={activeProjectId}
          activeThreadId={activeThreadId}
          onCreateProject={() => addRepository()}
          onOpenSettings={openSettings}
        />
        <SidebarResizeHandle width={sidebarWidth} onWidthChange={setSidebarWidth} />
        <SidebarInset className="min-w-0 overflow-hidden md:peer-data-[variant=inset]:m-0 md:peer-data-[variant=inset]:rounded-none md:peer-data-[variant=inset]:border-0 md:peer-data-[variant=inset]:shadow-none">
          <ThreadTabs
            projects={projects}
            threads={threads}
            activeProjectId={activeProjectId}
            activeThreadId={activeThreadId}
          />
          <div className="workspace-panel flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:mr-2 md:mb-2 md:rounded-xl md:border md:border-sidebar-border md:shadow-sm">
            <RepositoryDraftContext value={repositoryDraft}>
              <DeleteProjectContext value={setProjectIdToDelete}>
                {draftOpen ? <NewRepositoryComposer /> : children}
              </DeleteProjectContext>
            </RepositoryDraftContext>
          </div>
        </SidebarInset>

        {settingsUsed ? (
          <Suspense fallback={null}>
            <SettingsDialog
              activeTab={settingsTab}
              onSelect={selectSettingsTab}
              onClose={closeSettings}
            />
          </Suspense>
        ) : null}

        <DeleteDialog
          open={Boolean(projectToDelete)}
          onOpenChange={(open) => {
            if (!open) {
              setProjectIdToDelete(undefined);
              setDeleteError(undefined);
            }
          }}
          projectName={projectToDelete?.repoFullName ?? "this project"}
          isDeleting={isDeletingProject}
          onDelete={deleteProject}
        />
        {deleteError ? (
          <div className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 border border-destructive/30 bg-popover px-3 py-2 text-xs text-destructive">
            {deleteError}
          </div>
        ) : null}
      </SidebarProvider>
    </TooltipProvider>
  );
}
