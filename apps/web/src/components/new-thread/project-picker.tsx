import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@autopr/ui/components/command";
import { Popover, PopoverContent, PopoverTrigger } from "@autopr/ui/components/popover";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDown, FolderGit2, Loader2, Lock, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";

import { GitHubLogo } from "#/components/icons/github-logo";
import { useGithubAccount } from "#/components/settings/settings-github";
import { ghostPickerClassName } from "#/components/new-thread/new-thread-canvas";
import type { GithubRepositoryChoice } from "#/lib/github-api";
import { useGithubRepositories } from "#/lib/github-repositories";

type PickerProject = { projectId: string; repoFullName: string };

function repoName(repoFullName: string) {
  return repoFullName.split("/").at(-1) || repoFullName;
}

const groupClassName = "p-0 **:[[cmdk-group-heading]]:px-2.5 **:[[cmdk-group-heading]]:pt-2 **:[[cmdk-group-heading]]:pb-1 **:[[cmdk-group-heading]]:text-[11px] **:[[cmdk-group-heading]]:font-normal **:[[cmdk-group-heading]]:text-muted-foreground";
const itemClassName = "gap-2.5 rounded-md px-2.5 py-1.5 text-[13px]";

function repositoryChoices(
  projects: readonly PickerProject[] | undefined,
  repositoriesQuery: ReturnType<typeof useGithubRepositories>,
) {
  const projectNames = new Set(projects?.map((project) => project.repoFullName));
  const otherRepositories = repositoriesQuery.data?.repositories.filter((repository) => !projectNames.has(repository.fullName)) ?? [];
  const repositoriesError = repositoriesQuery.isError && !repositoriesQuery.data
    ? repositoriesQuery.error instanceof Error ? repositoriesQuery.error.message : "Could not load GitHub repositories."
    : undefined;
  return { otherRepositories, repositoriesError };
}

function triggerCopy(label: string | undefined) {
  if (!label) {
    return {
      ariaLabel: "Choose a repository",
      className: `${ghostPickerClassName} bg-muted/60 text-foreground`,
      text: "Choose a repository",
    };
  }
  return {
    ariaLabel: `Repository, currently ${label}`,
    className: `${ghostPickerClassName} max-w-56`,
    text: repoName(label),
  };
}

export function ProjectPicker({
  projects,
  activeProjectId,
  draftRepoFullName,
  defaultOpen = false,
  onAddRepository,
  onProjectChosen,
  onDeleteProject,
}: {
  projects: readonly PickerProject[] | undefined;
  activeProjectId?: string;
  draftRepoFullName?: string;
  defaultOpen?: boolean;
  onAddRepository: (repository: GithubRepositoryChoice) => void;
  onProjectChosen?: () => void;
  onDeleteProject?: (projectId: string) => void;
}) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(defaultOpen);
  const repositoriesQuery = useGithubRepositories();
  const githubAccount = useGithubAccount();
  const activeProject = projects?.find((project) => project.projectId === activeProjectId);
  const label = activeProject?.repoFullName ?? draftRepoFullName;
  const { otherRepositories, repositoriesError } = repositoryChoices(projects, repositoriesQuery);
  const trigger = triggerCopy(label);

  const close = () => setOpen(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        aria-label={trigger.ariaLabel}
        className={trigger.className}
      >
        <FolderGit2 className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{trigger.text}</span>
        <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent side="bottom" align="start" sideOffset={6} className="w-[min(22rem,calc(100vw-2rem))] overflow-hidden p-0">
        <Command>
          <div className="p-1.5 pb-0">
            <CommandInput placeholder="Search repositories" className="h-8 text-sm" />
          </div>
          <CommandList className="minimal-scrollbar max-h-80 p-1.5">
            {repositoriesQuery.isPending ? null : (
              <CommandEmpty className="py-6 text-sm text-muted-foreground">No matching repositories</CommandEmpty>
            )}
            {projects?.length ? (
              <CommandGroup heading="Your projects" className={groupClassName}>
                {projects.map((project) => (
                  <CommandItem
                    key={project.projectId}
                    value={project.repoFullName}
                    title={project.repoFullName}
                    data-checked={project.projectId === activeProjectId ? "true" : "false"}
                    onSelect={() => {
                      close();
                      onProjectChosen?.();
                      if (project.projectId === activeProjectId) return;
                      void navigate({ to: "/project/$projectId", params: { projectId: project.projectId } });
                    }}
                    className={itemClassName}
                  >
                    <FolderGit2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{repoName(project.repoFullName)}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
            {otherRepositories.length > 0 ? (
              <CommandGroup heading="GitHub" className={groupClassName}>
                {otherRepositories.map((repository) => (
                  <CommandItem
                    key={repository.id}
                    value={repository.fullName}
                    title={repository.fullName}
                    data-checked={repository.fullName === draftRepoFullName ? "true" : "false"}
                    onSelect={() => {
                      close();
                      onAddRepository(repository);
                    }}
                    className={itemClassName}
                  >
                    <GitHubLogo className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">
                      <span className="text-muted-foreground">{repository.owner}/</span>
                      {repository.name}
                    </span>
                    {repository.private ? <Lock className="size-3 text-muted-foreground" aria-label="Private" /> : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
            {repositoriesQuery.isPending ? (
              <p className="flex items-center gap-2 px-2.5 py-2 text-[13px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                Loading GitHub repositories
              </p>
            ) : null}
            {repositoriesError ? (
              <p role="alert" className="px-2.5 py-2 text-[13px] text-muted-foreground">{repositoriesError}</p>
            ) : null}
            <div className="-mx-1.5 my-1 h-px bg-border" aria-hidden="true" />
            <RepositoryActions
              repositoriesError={repositoriesError}
              installUrl={githubAccount.data?.installUrl}
              refreshing={repositoriesQuery.isFetching}
              onRefresh={() => void repositoriesQuery.refetch()}
              activeProject={activeProject}
              onDeleteProject={onDeleteProject}
              onClose={close}
            />
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function RepositoryActions({
  repositoriesError,
  installUrl,
  refreshing,
  onRefresh,
  activeProject,
  onDeleteProject,
  onClose,
}: {
  repositoriesError: string | undefined;
  installUrl: string | undefined;
  refreshing: boolean;
  onRefresh: () => void;
  activeProject: PickerProject | undefined;
  onDeleteProject?: (projectId: string) => void;
  onClose: () => void;
}) {
  return (
    <CommandGroup forceMount className="p-0">
      {repositoriesError ? (
        <CommandItem
          value="Connect GitHub"
          forceMount
          onSelect={() => window.location.assign(`/api/github/authorize?returnTo=${encodeURIComponent(window.location.href)}`)}
          className={itemClassName}
        >
          <GitHubLogo className="size-3.5" aria-hidden="true" />
          Connect GitHub
        </CommandItem>
      ) : null}
      {installUrl ? (
        <CommandItem
          value="Add repositories on GitHub"
          forceMount
          onSelect={() => window.open(installUrl, "_blank", "noopener,noreferrer")}
          className={`${itemClassName} text-muted-foreground`}
        >
          <GitHubLogo className="size-3.5" aria-hidden="true" />
          Add repositories on GitHub
        </CommandItem>
      ) : null}
      <CommandItem
        value="Refresh repositories"
        forceMount
        disabled={refreshing}
        onSelect={onRefresh}
        className={`${itemClassName} text-muted-foreground`}
      >
        <RefreshCw className={refreshing ? "size-3.5 animate-spin" : "size-3.5"} aria-hidden="true" />
        Refresh from GitHub
      </CommandItem>
      {activeProject && onDeleteProject ? (
        <CommandItem
          value={`Delete ${activeProject.repoFullName}`}
          forceMount
          onSelect={() => {
            onClose();
            onDeleteProject(activeProject.projectId);
          }}
          className={`${itemClassName} text-destructive data-selected:text-destructive`}
        >
          <Trash2 className="size-3.5" aria-hidden="true" />
          Delete {repoName(activeProject.repoFullName)}
        </CommandItem>
      ) : null}
    </CommandGroup>
  );
}
