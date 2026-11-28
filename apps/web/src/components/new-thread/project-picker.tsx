import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { useNavigate } from "@tanstack/react-router";
import { Check, ChevronDown, FolderGit2, FolderPlus, Trash2 } from "lucide-react";

import { ghostPickerClassName } from "#/components/new-thread/new-thread-canvas";

type PickerProject = { projectId: string; repoFullName: string };

function repoName(repoFullName: string) {
  return repoFullName.split("/").at(-1) || repoFullName;
}

export function ProjectPicker({
  projects,
  activeProjectId,
  onCreateProject,
  onDeleteProject,
}: {
  projects: readonly PickerProject[] | undefined;
  activeProjectId?: string;
  onCreateProject: () => void;
  onDeleteProject?: (projectId: string) => void;
}) {
  const navigate = useNavigate();
  const activeProject = projects?.find((project) => project.projectId === activeProjectId);

  if (!projects?.length) {
    return (
      <button type="button" onClick={onCreateProject} className={`${ghostPickerClassName} bg-muted/60 text-foreground`}>
        <FolderGit2 className="size-3.5" aria-hidden="true" />
        Choose a repository
        <ChevronDown className="size-3.5 opacity-60" aria-hidden="true" />
      </button>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={activeProject ? `Project, currently ${activeProject.repoFullName}` : "Choose a repository"}
        className={`${ghostPickerClassName} max-w-56`}
      >
        <FolderGit2 className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{activeProject ? repoName(activeProject.repoFullName) : "Choose a repository"}</span>
        <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" sideOffset={6} className="w-64 p-1">
        {projects.map((project) => (
          <DropdownMenuItem
            key={project.projectId}
            title={project.repoFullName}
            onClick={() => {
              if (project.projectId === activeProjectId) return;
              void navigate({ to: "/project/$projectId", params: { projectId: project.projectId } });
            }}
          >
            <FolderGit2 className="text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{repoName(project.repoFullName)}</span>
            {project.projectId === activeProjectId ? <Check className="size-3.5 text-muted-foreground" aria-hidden="true" /> : null}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onCreateProject}>
          <FolderPlus aria-hidden="true" />
          Add project
        </DropdownMenuItem>
        {activeProject && onDeleteProject ? (
          <DropdownMenuItem variant="destructive" onClick={() => onDeleteProject(activeProject.projectId)}>
            <Trash2 aria-hidden="true" />
            Delete {repoName(activeProject.repoFullName)}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
