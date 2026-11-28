import { api } from "@autopr/backend/convex/_generated/api";
import { mostRecentProject } from "@autopr/backend/convex/lib/projectRecency";
import type { SandboxProvider } from "@autopr/config/sandbox-providers";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@autopr/ui/components/dialog";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@autopr/ui/components/sidebar";
import { TooltipProvider } from "@autopr/ui/components/tooltip";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  useMutation as useReactMutation,
  useQuery as useReactQuery,
} from "@tanstack/react-query";
import { useAction, useConvexAuth, useQuery } from "convex/react";
import {
  createContext,
  useCallback,
  use,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { CreateSandboxPanel } from "#/components/dashboard/create-sandbox-panel";
import { DeleteDialog } from "#/components/dashboard/delete-dialog";
import {
  isSettingsTab,
  SettingsDialog,
  type SettingsTab,
} from "#/components/settings/settings-workspace";
import { ThreadTabs } from "#/components/thread-tabs";
import { WorkspaceSidebar } from "#/components/workspace-sidebar";
import { fetchJson } from "#/lib/fetch-json";
import type { GithubOAuthBranch, GithubOAuthRepository } from "#/lib/github-api";
import { useGithubBranches } from "#/lib/github-branches";

const EMPTY_REPOSITORIES: GithubOAuthRepository[] = [];
const OpenCreateProjectContext = createContext<() => void>(() => undefined);
const DeleteProjectContext = createContext<(projectId: string) => void>(() => undefined);

export function useOpenCreateProject() {
  return use(OpenCreateProjectContext);
}

export function useDeleteProject() {
  return use(DeleteProjectContext);
}
const EMPTY_BRANCHES: GithubOAuthBranch[] = [];

function WorkspaceCreateSandboxDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const { isAuthenticated } = useConvexAuth();
  const [selectedRepoFullNameOverride, setSelectedRepoFullNameOverride] = useState<string | undefined>();
  const [selectedBranchOverride, setSelectedBranchOverride] = useState<
    { repoFullName: string; branchName: string } | undefined
  >();
  const [repoSearch, setRepoSearch] = useState("");
  const [selectedSandboxProvider, setSelectedSandboxProvider] = useState<SandboxProvider>("daytona");
  const [isConnectingGithub, setIsConnectingGithub] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const repositoriesQuery = useReactQuery({
    queryKey: ["github", "repositories"],
    enabled: isAuthenticated && open,
    retry: false,
    queryFn: () => fetchJson<{ repositories: GithubOAuthRepository[] }>("/api/github/repositories"),
  });

  const repositories = repositoriesQuery.data?.repositories ?? EMPTY_REPOSITORIES;
  const refetchRepositories = repositoriesQuery.refetch;
  const isLoadingRepos = repositoriesQuery.isPending && open;
  const isRefreshingRepos = repositoriesQuery.isFetching && !repositoriesQuery.isPending;
  const isGithubConnected = !repositoriesQuery.isError || repositories.length > 0;
  const repoError =
    repositoriesQuery.error instanceof Error
      ? repositoriesQuery.error.message
      : repositoriesQuery.isError
        ? "Could not load GitHub repositories."
        : undefined;

  const selectedRepoFullName =
    selectedRepoFullNameOverride &&
    repositories.some((repo) => repo.fullName === selectedRepoFullNameOverride)
      ? selectedRepoFullNameOverride
      : repositories[0]?.fullName ?? "";
  const selectedRepo = useMemo(
    () => repositories.find((r) => r.fullName === selectedRepoFullName),
    [repositories, selectedRepoFullName],
  );

  const filteredRepositories = useMemo(() => {
    const search = repoSearch.trim().toLowerCase();
    if (!search) return repositories;
    return repositories.filter((r) => r.fullName.toLowerCase().includes(search));
  }, [repoSearch, repositories]);

  const branchesQuery = useGithubBranches(selectedRepo, isAuthenticated && open);

  const branches = branchesQuery.data?.branches ?? EMPTY_BRANCHES;
  const githubAppInstallation = branchesQuery.data?.githubApp;
  const defaultBranchName =
    selectedRepo && branches.some((branch) => branch.name === selectedRepo.defaultBranch)
      ? selectedRepo.defaultBranch
      : branches[0]?.name ?? "";
  const selectedBranch =
    selectedBranchOverride?.repoFullName === selectedRepoFullName &&
    branches.some((branch) => branch.name === selectedBranchOverride.branchName)
      ? selectedBranchOverride.branchName
      : defaultBranchName;
  const isLoadingBranches = branchesQuery.isPending && Boolean(selectedRepo);
  const branchesError =
    branchesQuery.error instanceof Error
      ? branchesQuery.error.message
      : branchesQuery.isError
        ? "Could not load branches."
        : undefined;

  const createProjectMutation = useReactMutation({
    mutationFn: async () => {
      if (!selectedRepo || !selectedBranch) {
        throw new Error("Select a GitHub repository and branch.");
      }
      if (!githubAppInstallation?.installed) {
        throw new Error("Install Autopr on this repository before creating its sandbox.");
      }

      return fetchJson<{ projectId: string }>("/api/projects/from-github", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repository: {
            id: selectedRepo.id,
            fullName: selectedRepo.fullName,
            owner: selectedRepo.owner,
            name: selectedRepo.name,
            htmlUrl: selectedRepo.htmlUrl,
            cloneUrl: selectedRepo.cloneUrl,
            defaultBranch: selectedRepo.defaultBranch,
          },
          branch: selectedBranch,
          sandboxProvider: selectedSandboxProvider,
        }),
      });
    },
    onMutate: () => {
      setError(undefined);
    },
    onSuccess: (data) => {
      onOpenChange(false);
      navigate({ to: "/project/$projectId", params: { projectId: data.projectId } });
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : "Could not create the project sandbox.");
    },
  });

  const isCreating = createProjectMutation.isPending;

  const refreshRepositories = useCallback(async () => {
    setError(undefined);
    await refetchRepositories();
  }, [refetchRepositories]);

  function connectGithub() {
    setIsConnectingGithub(true);
    setError(undefined);
    window.location.assign(`/api/github/connect?returnTo=${encodeURIComponent(window.location.href)}`);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[calc(100svh-2rem)] max-h-[46rem] flex-col gap-0 overflow-hidden p-0 sm:h-auto sm:max-w-lg">
        <DialogHeader className="shrink-0 border-b border-border px-4 py-3">
          <DialogTitle>Create a sandbox</DialogTitle>
          <DialogDescription>
            Choose a repository, a branch, and where it runs.
          </DialogDescription>
        </DialogHeader>
        <div className="minimal-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
          <CreateSandboxPanel
            isGithubConnected={isGithubConnected}
            isConnectingGithub={isConnectingGithub}
            isLoadingRepos={isLoadingRepos}
            isRefreshingRepos={isRefreshingRepos}
            isLoadingBranches={isLoadingBranches}
            isCreating={isCreating}
            filteredRepositories={filteredRepositories}
            branches={branches}
            selectedRepoFullName={selectedRepoFullName}
            selectedBranch={selectedBranch}
            selectedSandboxProvider={selectedSandboxProvider}
            repoSearch={repoSearch}
            selectedRepo={selectedRepo}
            githubAppInstallation={githubAppInstallation}
            error={error ?? repoError ?? branchesError}
            onConnectGithub={connectGithub}
            onRefreshRepos={refreshRepositories}
            onRepoSearchChange={setRepoSearch}
            onRepoChange={setSelectedRepoFullNameOverride}
            onBranchChange={(branchName) =>
              setSelectedBranchOverride({ repoFullName: selectedRepoFullName, branchName })
            }
            onSandboxProviderChange={setSelectedSandboxProvider}
            onCreate={() => createProjectMutation.mutate()}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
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
  const { isAuthenticated } = useConvexAuth();
  const projects = useQuery(api.projects.list, isAuthenticated ? {} : "skip");
  const threads = useQuery(api.threads.listForSidebar, isAuthenticated ? {} : "skip");
  const removeProjectWithSandbox = useAction(api.projectActions.removeWithSandbox);
  const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);
  const [projectIdToDelete, setProjectIdToDelete] = useState<string | undefined>();
  const [isDeletingProject, setIsDeletingProject] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>();
  const openCreateProject = useCallback(() => {
    setIsCreateDialogOpen(true);
  }, []);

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
      search: (prev) => ({ ...prev, settings: tab }),
      replace: true,
    });
  }, [navigate]);
  const openSettings = useCallback(() => selectSettingsTab("overview"), [selectSettingsTab]);
  const closeSettings = useCallback(() => selectSettingsTab(undefined), [selectSettingsTab]);

  return (
    <TooltipProvider>
      <SidebarProvider className="project-shell h-dvh max-h-dvh overflow-hidden">
        <WorkspaceSidebar
          projects={projects}
          threads={threads}
          activeProjectId={activeProjectId}
          activeThreadId={activeThreadId}
          onCreateProject={openCreateProject}
          onOpenSettings={openSettings}
        />
        <div className="fixed left-3 top-[calc(env(safe-area-inset-top)+0.5rem)] z-40 md:hidden">
          <SidebarTrigger className="border border-border bg-background" />
        </div>
        <SidebarInset className="min-w-0 overflow-hidden">
          <ThreadTabs
            projects={projects}
            threads={threads}
            activeProjectId={activeProjectId}
            activeThreadId={activeThreadId}
          />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <OpenCreateProjectContext value={openCreateProject}>
              <DeleteProjectContext value={setProjectIdToDelete}>
                {children}
              </DeleteProjectContext>
            </OpenCreateProjectContext>
          </div>
        </SidebarInset>

        <SettingsDialog
          activeTab={settingsTab}
          onSelect={selectSettingsTab}
          onClose={closeSettings}
        />

        <WorkspaceCreateSandboxDialog
          open={isCreateDialogOpen}
          onOpenChange={setIsCreateDialogOpen}
        />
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
