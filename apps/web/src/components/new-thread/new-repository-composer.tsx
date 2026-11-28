import { api } from "@autopr/backend/convex/_generated/api";
import { sandboxProviderLabel } from "@autopr/config/sandbox-providers";
import { useMutation as useReactMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useConvexAuth, useQuery } from "convex/react";
import { ExternalLink, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { BranchPicker } from "#/components/branch-picker";
import { EnvironmentPicker } from "#/components/new-thread/environment-picker";
import { NewThreadCanvas } from "#/components/new-thread/new-thread-canvas";
import { ProjectPicker } from "#/components/new-thread/project-picker";
import { useRepositoryDraft } from "#/components/new-thread/repository-draft";
import { fetchJson } from "#/lib/fetch-json";
import type { GithubOAuthBranch, GithubOAuthRepository } from "#/lib/github-api";
import { useGithubBranches } from "#/lib/github-branches";

const EMPTY_BRANCHES: GithubOAuthBranch[] = [];

export function NewRepositoryComposer() {
  const navigate = useNavigate();
  const { isAuthenticated } = useConvexAuth();
  const projects = useQuery(api.projects.list, isAuthenticated ? {} : "skip");
  const { repository, provider, addRepository, closeDraft, setProvider } = useRepositoryDraft();
  const [branchChoice, setBranchChoice] = useState<{ repository: string; branch: string }>();
  const branchesQuery = useGithubBranches(repository, isAuthenticated);
  const branches = branchesQuery.data?.branches ?? EMPTY_BRANCHES;
  const githubApp = branchesQuery.data?.githubApp;
  const defaultBranch = repository && branches.some((branch) => branch.name === repository.defaultBranch)
    ? repository.defaultBranch
    : branches[0]?.name ?? "";
  const chosenBranch = branchChoice?.repository === repository?.fullName ? branchChoice?.branch : undefined;
  const branch = chosenBranch && branches.some((option) => option.name === chosenBranch) ? chosenBranch : defaultBranch;

  const openedProjectRef = useRef<string>(undefined);
  const knownProjectIdsRef = useRef<ReadonlySet<string>>(undefined);
  const openProject = useCallback((projectId: string) => {
    if (openedProjectRef.current) return;
    openedProjectRef.current = projectId;
    closeDraft();
    void navigate({ to: "/project/$projectId", params: { projectId } });
  }, [closeDraft, navigate]);

  const createProject = useReactMutation({
    mutationFn: async (repository: GithubOAuthRepository | undefined) => {
      if (!repository || !branch) throw new Error("Choose a repository and branch.");
      return fetchJson<{ projectId: string }>("/api/projects/from-github", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repository: {
            id: repository.id,
            fullName: repository.fullName,
            owner: repository.owner,
            name: repository.name,
            htmlUrl: repository.htmlUrl,
            cloneUrl: repository.cloneUrl,
            defaultBranch: repository.defaultBranch,
          },
          branch,
          sandboxProvider: provider,
        }),
      });
    },
    onMutate: () => {
      openedProjectRef.current = undefined;
      knownProjectIdsRef.current = projects && new Set(projects.map((project) => project.projectId));
    },
    onSuccess: ({ projectId }) => openProject(projectId),
  });

  const knownProjectIds = knownProjectIdsRef.current;
  const submittedRepository = createProject.isPending && knownProjectIds ? createProject.variables : undefined;
  const creatingProjectId = submittedRepository
    ? projects?.find((project) => project.repoFullName === submittedRepository.fullName
      && project.sandboxStatus === "creating"
      && !knownProjectIds?.has(project.projectId))?.projectId
    : undefined;
  useEffect(() => {
    if (creatingProjectId) openProject(creatingProjectId);
  }, [creatingProjectId, openProject]);

  const needsGithubApp = Boolean(repository && githubApp && !githubApp.installed);
  const branchesError = branchesQuery.error instanceof Error ? branchesQuery.error.message : undefined;
  const createError = createProject.error instanceof Error ? createProject.error.message : undefined;
  const canCreate = Boolean(repository && branch && githubApp?.installed && !createProject.isPending);

  return (
    <NewThreadCanvas
      toolbar={(
        <>
          <ProjectPicker
            projects={projects}
            draftRepoFullName={repository?.fullName}
            defaultOpen={!repository}
            onAddRepository={addRepository}
            onProjectChosen={closeDraft}
          />
          <EnvironmentPicker provider={provider} onProviderChange={setProvider} />
          {repository ? (
            <div className="ml-auto flex min-w-0 items-center">
              <BranchPicker
                variant="ghost"
                branches={branches}
                selectedBranch={branch}
                defaultBranch={repository.defaultBranch}
                isLoading={branchesQuery.isPending}
                emptyLabel="No branches available"
                disabled={createProject.isPending}
                onBranchChange={(next) => setBranchChoice({ repository: repository.fullName, branch: next })}
              />
            </div>
          ) : null}
        </>
      )}
      footer={(
        <div className="space-y-2 pt-3 empty:hidden">
          {needsGithubApp && githubApp ? (
            <div className="flex items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-border/70 bg-background/80 px-3 py-2 text-[13px] text-muted-foreground">
              <span>
                {githubApp.action === "configure"
                  ? `Give the Autopr GitHub App access to ${repository?.fullName}.`
                  : `Install the Autopr GitHub App on ${repository?.fullName}.`}
              </span>
              <a href={githubApp.installUrl} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground underline-offset-4 hover:underline">
                {githubApp.action === "configure" ? "Grant access" : "Install app"}
                <ExternalLink className="size-3" aria-hidden="true" />
              </a>
            </div>
          ) : null}
          {createError ?? branchesError ? (
            <p role="alert" className="rounded-[var(--radius-lg)] border border-destructive/25 px-3 py-2 text-[13px] text-destructive">
              {createError ?? branchesError}
            </p>
          ) : null}
        </div>
      )}
    >
      <div className="autopr-chat-composer overflow-hidden rounded-[var(--radius-xl)] border shadow-[0_12px_40px_-24px_rgb(0_0_0/0.45)]">
        <div className="px-4 pt-3.5">
          <textarea
            aria-label="Thread prompt"
            disabled
            rows={2}
            placeholder={repository
              ? `Create a ${sandboxProviderLabel(provider)} sandbox for ${repository.name}, then ask anything…`
              : "Choose a repository, then ask anything…"}
            className="w-full resize-none bg-transparent text-[14px] leading-relaxed outline-none placeholder:text-muted-foreground/60 disabled:cursor-not-allowed"
            style={{ minHeight: "52px" }}
          />
        </div>
        <div className="flex items-center justify-end gap-2 px-2 pb-2 pt-1">
          {repository && branchesQuery.isPending ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="size-3 animate-spin" aria-hidden="true" />
              Checking access
            </span>
          ) : null}
          <button
            type="button"
            disabled={!canCreate}
            onClick={() => createProject.mutate(repository)}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[var(--radius-md)] bg-primary px-3 text-[13px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-30"
          >
            {createProject.isPending ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            {createProject.isPending ? "Creating sandbox…" : "Create sandbox"}
          </button>
        </div>
      </div>
    </NewThreadCanvas>
  );
}
