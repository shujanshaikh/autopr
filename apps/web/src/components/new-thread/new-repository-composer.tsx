import { api } from "@autopr/backend/convex/_generated/api";
import { agentModelKey, selectAgentModel, selectAgentReasoningEffort } from "@autopr/backend/convex/lib/agentModels";
import type { ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { useMutation as useReactMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery } from "convex/react";
import { ArrowUp, ExternalLink, Loader } from "@autopr/ui/components/icons";
import { useState, type ComponentProps, type FormEvent, type ReactNode } from "react";

import { AgentModelPicker } from "#/components/agent-model-picker";
import { BranchPicker } from "#/components/branch-picker";
import { BranchModeToggle } from "#/components/new-thread/branch-mode-toggle";
import { ModelConnectionNotice } from "#/components/model-connection-notice";
import { EnvironmentPicker } from "#/components/new-thread/environment-picker";
import { NewThreadCanvas } from "#/components/new-thread/new-thread-canvas";
import { ProjectPicker } from "#/components/new-thread/project-picker";
import { useRepositoryDraft } from "#/components/new-thread/repository-draft";
import { ThreadStartPreview } from "#/components/thread/thread-start-preview";
import { fetchJson } from "#/lib/fetch-json";
import type { GithubOAuthBranch, GithubRepositoryChoice } from "#/lib/github-api";
import { useGithubBranches, useGithubInstallation, type GithubAppInstallation } from "#/lib/github-branches";
import { useModelProviders } from "#/lib/model-providers";
import { useSignedIn } from "#/lib/signed-in";
import { buildThreadStartNavigation } from "#/lib/thread-start-navigation";

const EMPTY_BRANCHES: GithubOAuthBranch[] = [];

export function NewRepositoryComposer() {
  const navigate = useNavigate();
  const isAuthenticated = useSignedIn();
  const projects = useQuery(api.projects.list, isAuthenticated ? {} : "skip");
  const createThread = useMutation(api.threads.create);
  const modelProviders = useModelProviders(isAuthenticated);
  const { repository, addRepository, closeDraft } = useRepositoryDraft();
  const [prompt, setPrompt] = useState("");
  const [modelChoice, setModelChoice] = useState<string>();
  const [reasoningChoice, setReasoningChoice] = useState<ReasoningEffort>();
  const { modelOptions } = modelProviders;
  const selectedModel = selectAgentModel(modelOptions, modelOptions.find((option) => option.key === modelChoice));
  const reasoningEfforts = selectedModel?.reasoningEfforts ?? [];
  const reasoningEffort = selectAgentReasoningEffort(selectedModel, reasoningChoice);
  const [branchChoice, setBranchChoice] = useState<{ repository: string; branch: string }>();
  const [continueOnBranch, setContinueOnBranch] = useState(false);
  const branchesQuery = useGithubBranches(repository, isAuthenticated);
  const branches = branchesQuery.data?.branches ?? EMPTY_BRANCHES;
  const installationQuery = useGithubInstallation(repository, isAuthenticated);
  const githubApp = installationQuery.data;
  const branch = resolveBranch(repository, branchesQuery.data?.branches, branchChoice);

  const startThread = useReactMutation({
    mutationFn: async (text: string) => {
      if (!repository || !branch) throw new Error("Choose a repository and branch.");
      const { projectId } = await fetchJson<{ projectId: string }>("/api/projects/from-github", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repository: {
            id: repository.id,
            fullName: repository.fullName,
            owner: repository.owner,
            name: repository.name,
            defaultBranch: repository.defaultBranch,
          },
          branch,
        }),
      });
      const threadId = await createThread({
        projectId,
        title: DEFAULT_THREAD_TITLE,
        baseBranch: branch,
        continueOnBranch,
        agentProvider: selectedModel?.provider,
        agentModel: selectedModel?.modelId,
        agentReasoningEffort: reasoningEffort,
      });
      return buildThreadStartNavigation({
        projectId,
        threadId,
        prompt: text,
        provider: selectedModel?.provider,
        model: selectedModel?.modelId,
        reasoningEffort,
      });
    },
    onSuccess: (navigation) => {
      closeDraft();
      void navigate(navigation);
    },
  });

  const loadError = errorMessage(branchesQuery.error) ?? errorMessage(installationQuery.error);
  const startError = errorMessage(startThread.error);
  const { needsGithubApp, canSend } = composerReadiness({
    repository,
    branch,
    githubApp,
    connected: modelProviders.connected,
    selectedModel,
    prompt,
    starting: startThread.isPending,
  });

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (canSend) startThread.mutate(prompt.trim());
  };

  if (startThread.isPending || startThread.isSuccess) {
    return <ThreadStartPreview prompt={startThread.variables ?? prompt} header={DEFAULT_THREAD_TITLE} />;
  }

  return (
    <NewThreadCanvas
      heading={{ kicker: repository?.fullName ?? "New repository", title: repository ? "What should we build first?" : "Pick a repository to start" }}
      toolbar={(
        <ComposerToolbar
          projects={projects}
          repository={repository}
          branches={branches}
          branch={branch}
          branchesLoading={branchesQuery.isPending}
          onAddRepository={addRepository}
          onProjectChosen={closeDraft}
          onBranchChoice={setBranchChoice}
        />
      )}
      footer={(
        <ComposerFooter
          githubApp={needsGithubApp ? githubApp : undefined}
          repoFullName={repository?.fullName}
          error={startError ?? loadError}
        />
      )}
    >
      <ComposerForm
        repository={repository}
        issue={modelProviders.issue}
        prompt={prompt}
        onPromptChange={setPrompt}
        onSubmit={submit}
        models={modelOptions}
        selectedModel={selectedModel}
        onModelChange={setModelChoice}
        reasoning={{ efforts: reasoningEfforts, value: reasoningEffort, onValueChange: setReasoningChoice }}
        branchMode={(
          <BranchModeToggle
            branch={branch}
            continueOnBranch={continueOnBranch}
            disabled={!repository}
            onChange={setContinueOnBranch}
          />
        )}
        checkingAccess={installationQuery.isPending}
        canSend={canSend}
      />
    </NewThreadCanvas>
  );
}

function resolveBranch(
  repository: GithubRepositoryChoice | undefined,
  branches: readonly GithubOAuthBranch[] | undefined,
  branchChoice: { repository: string; branch: string } | undefined,
) {
  const chosenBranch = branchChoice?.repository === repository?.fullName ? branchChoice?.branch : undefined;
  if (!branches) return chosenBranch ?? repository?.defaultBranch ?? "";
  const defaultBranch = repository && branches.some((branch) => branch.name === repository.defaultBranch)
    ? repository.defaultBranch
    : branches[0]?.name ?? "";
  return chosenBranch && branches.some((option) => option.name === chosenBranch) ? chosenBranch : defaultBranch;
}

function composerReadiness({
  repository,
  branch,
  githubApp,
  connected,
  selectedModel,
  prompt,
  starting,
}: {
  repository: GithubRepositoryChoice | undefined;
  branch: string;
  githubApp: GithubAppInstallation | undefined;
  connected: boolean;
  selectedModel: ReturnType<typeof selectAgentModel>;
  prompt: string;
  starting: boolean;
}) {
  const needsGithubApp = Boolean(repository && githubApp && !githubApp.installed);
  const ready = Boolean(repository && branch && githubApp?.installed && connected && selectedModel);
  return { needsGithubApp, canSend: ready && prompt.trim().length > 0 && !starting };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : undefined;
}

function ComposerToolbar({
  projects,
  repository,
  branches,
  branch,
  branchesLoading,
  onAddRepository,
  onProjectChosen,
  onBranchChoice,
}: {
  projects: ComponentProps<typeof ProjectPicker>["projects"];
  repository: GithubRepositoryChoice | undefined;
  branches: readonly GithubOAuthBranch[];
  branch: string;
  branchesLoading: boolean;
  onAddRepository: (repository: GithubRepositoryChoice) => void;
  onProjectChosen: () => void;
  onBranchChoice: (choice: { repository: string; branch: string }) => void;
}) {
  return (
    <>
      <ProjectPicker
        projects={projects}
        draftRepoFullName={repository?.fullName}
        defaultOpen={!repository}
        onAddRepository={onAddRepository}
        onProjectChosen={onProjectChosen}
      />
      <EnvironmentPicker />
      {repository ? (
        <div className="ml-auto flex min-w-0 items-center">
          <BranchPicker
            variant="ghost"
            branches={branches}
            selectedBranch={branch}
            defaultBranch={repository.defaultBranch}
            isLoading={branchesLoading}
            emptyLabel="No branches available"
            disabled={false}
            onBranchChange={(next) => onBranchChoice({ repository: repository.fullName, branch: next })}
          />
        </div>
      ) : null}
    </>
  );
}

function ComposerFooter({
  githubApp,
  repoFullName,
  error,
}: {
  githubApp: GithubAppInstallation | undefined;
  repoFullName: string | undefined;
  error: string | undefined;
}) {
  return (
    <div className="space-y-2 pt-3 empty:hidden">
      {githubApp ? (
        <div className="flex items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-border/70 bg-background/80 px-3 py-2 text-[13px] text-muted-foreground">
          <span>
            {githubApp.action === "configure"
              ? `Give the Autopr GitHub App access to ${repoFullName}.`
              : `Install the Autopr GitHub App on ${repoFullName}.`}
          </span>
          <a href={githubApp.installUrl} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground underline-offset-4 hover:underline">
            {githubApp.action === "configure" ? "Grant access" : "Install app"}
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="rounded-[var(--radius-lg)] border border-destructive/25 px-3 py-2 text-[13px] text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function ComposerForm({
  repository,
  issue,
  prompt,
  onPromptChange,
  onSubmit,
  models,
  selectedModel,
  onModelChange,
  reasoning,
  branchMode,
  checkingAccess,
  canSend,
}: {
  repository: GithubRepositoryChoice | undefined;
  issue: ComponentProps<typeof ModelConnectionNotice>["issue"];
  prompt: string;
  onPromptChange: (prompt: string) => void;
  onSubmit: (event?: FormEvent) => void;
  models: ComponentProps<typeof AgentModelPicker>["models"];
  selectedModel: ReturnType<typeof selectAgentModel>;
  onModelChange: (key: string) => void;
  reasoning: ComponentProps<typeof AgentModelPicker>["reasoning"];
  branchMode: ReactNode;
  checkingAccess: boolean;
  canSend: boolean;
}) {
  return (
    <form onSubmit={onSubmit} className="autopr-chat-composer overflow-hidden rounded-[var(--radius-xl)] border shadow-[0_12px_40px_-24px_rgb(0_0_0/0.45)]">
      <ModelConnectionNotice issue={repository ? issue : undefined} className="rounded-t-[var(--radius-xl)] border-b-border/40 bg-transparent px-3.5" />
      <div className="px-4 pt-3.5">
        <textarea
          aria-label="Thread prompt"
          value={prompt}
          onChange={(event) => onPromptChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) onSubmit(event);
          }}
          disabled={!repository}
          rows={2}
          placeholder={repository ? `Ask anything about ${repository.name}…` : "Choose a repository, then ask anything…"}
          className="w-full resize-none bg-transparent text-[length:calc(14px*var(--chat-text-scale))] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/60 disabled:cursor-not-allowed"
          style={{ minHeight: "52px", maxHeight: "200px" }}
        />
      </div>
      <div className="flex items-center gap-2 px-2 pb-2 pt-1">
        <div className="mr-auto flex min-w-0 items-center gap-0.5">
          <AgentModelPicker
            models={models}
            value={selectedModel ? agentModelKey(selectedModel) : ""}
            onValueChange={onModelChange}
            compact
            triggerClassName="max-w-[15rem]"
            disabled={!repository || models.length === 0}
            reasoning={reasoning}
          />
          {branchMode}
        </div>
        {repository && checkingAccess ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader className="size-3 animate-spin" aria-hidden="true" />
            Checking access
          </span>
        ) : null}
        <button
          type="submit"
          aria-label="Start thread"
          disabled={!canSend}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-30"
        >
          <ArrowUp className="size-4" aria-hidden="true" />
        </button>
      </div>
    </form>
  );
}
