import { api } from "@autopr/backend/convex/_generated/api";
import { agentModelKey, selectAgentModel, selectAgentReasoningEffort } from "@autopr/backend/convex/lib/agentModels";
import type { CodexReasoningEffort } from "@autopr/backend/convex/lib/codexModels";
import { getProjectReasoningEfforts } from "@autopr/backend/convex/lib/projectSettings";
import { DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { useMutation as useReactMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import { ArrowUp, ExternalLink, Loader2 } from "lucide-react";
import { useState, type FormEvent } from "react";

import { AgentModelPicker } from "#/components/agent-model-picker";
import { BranchPicker } from "#/components/branch-picker";
import { ModelConnectionNotice } from "#/components/model-connection-notice";
import { EnvironmentPicker } from "#/components/new-thread/environment-picker";
import { NewThreadCanvas } from "#/components/new-thread/new-thread-canvas";
import { ProjectPicker } from "#/components/new-thread/project-picker";
import { useRepositoryDraft } from "#/components/new-thread/repository-draft";
import { ThreadStartPreview } from "#/components/thread/thread-start-preview";
import { fetchJson } from "#/lib/fetch-json";
import type { GithubOAuthBranch } from "#/lib/github-api";
import { useGithubBranches } from "#/lib/github-branches";
import { useModelProviders } from "#/lib/model-providers";
import { buildThreadStartNavigation } from "#/lib/thread-start-navigation";

const EMPTY_BRANCHES: GithubOAuthBranch[] = [];

export function NewRepositoryComposer() {
  const navigate = useNavigate();
  const { isAuthenticated } = useConvexAuth();
  const projects = useQuery(api.projects.list, isAuthenticated ? {} : "skip");
  const createThread = useMutation(api.threads.create);
  const modelProviders = useModelProviders(isAuthenticated);
  const { repository, addRepository, closeDraft } = useRepositoryDraft();
  const [prompt, setPrompt] = useState("");
  const [modelChoice, setModelChoice] = useState<string>();
  const [reasoningChoice, setReasoningChoice] = useState<CodexReasoningEffort>();
  const { modelOptions } = modelProviders;
  const selectedModel = selectAgentModel(modelOptions, modelOptions.find((option) => option.key === modelChoice));
  const reasoningEfforts = getProjectReasoningEfforts(selectedModel);
  const reasoningEffort = selectAgentReasoningEffort(selectedModel, reasoningChoice);
  const [branchChoice, setBranchChoice] = useState<{ repository: string; branch: string }>();
  const branchesQuery = useGithubBranches(repository, isAuthenticated);
  const branches = branchesQuery.data?.branches ?? EMPTY_BRANCHES;
  const githubApp = branchesQuery.data?.githubApp;
  const defaultBranch = repository && branches.some((branch) => branch.name === repository.defaultBranch)
    ? repository.defaultBranch
    : branches[0]?.name ?? "";
  const chosenBranch = branchChoice?.repository === repository?.fullName ? branchChoice?.branch : undefined;
  const branch = chosenBranch && branches.some((option) => option.name === chosenBranch) ? chosenBranch : defaultBranch;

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
            htmlUrl: repository.htmlUrl,
            cloneUrl: repository.cloneUrl,
            defaultBranch: repository.defaultBranch,
          },
          branch,
        }),
      });
      const threadId = await createThread({
        projectId,
        title: DEFAULT_THREAD_TITLE,
        baseBranch: branch,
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

  const needsGithubApp = Boolean(repository && githubApp && !githubApp.installed);
  const branchesError = branchesQuery.error instanceof Error ? branchesQuery.error.message : undefined;
  const startError = startThread.error instanceof Error ? startThread.error.message : undefined;
  const ready = Boolean(repository && branch && githubApp?.installed && modelProviders.connected && selectedModel);
  const canSend = ready && prompt.trim().length > 0 && !startThread.isPending;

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
        <>
          <ProjectPicker
            projects={projects}
            draftRepoFullName={repository?.fullName}
            defaultOpen={!repository}
            onAddRepository={addRepository}
            onProjectChosen={closeDraft}
          />
          <EnvironmentPicker />
          {repository ? (
            <div className="ml-auto flex min-w-0 items-center">
              <BranchPicker
                variant="ghost"
                branches={branches}
                selectedBranch={branch}
                defaultBranch={repository.defaultBranch}
                isLoading={branchesQuery.isPending}
                emptyLabel="No branches available"
                disabled={false}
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
          {startError ?? branchesError ? (
            <p role="alert" className="rounded-[var(--radius-lg)] border border-destructive/25 px-3 py-2 text-[13px] text-destructive">
              {startError ?? branchesError}
            </p>
          ) : null}
        </div>
      )}
    >
      <form onSubmit={submit} className="autopr-chat-composer overflow-hidden rounded-[var(--radius-xl)] border shadow-[0_12px_40px_-24px_rgb(0_0_0/0.45)]">
        <ModelConnectionNotice issue={repository ? modelProviders.issue : undefined} className="rounded-t-[var(--radius-xl)] border-b-border/40 bg-transparent px-3.5" />
        <div className="px-4 pt-3.5">
          <textarea
            aria-label="Thread prompt"
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) submit(event);
            }}
            disabled={!repository}
            rows={2}
            placeholder={repository ? `Ask anything about ${repository.name}…` : "Choose a repository, then ask anything…"}
            className="w-full resize-none bg-transparent text-[14px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/60 disabled:cursor-not-allowed"
            style={{ minHeight: "52px", maxHeight: "200px" }}
          />
        </div>
        <div className="flex items-center gap-2 px-2 pb-2 pt-1">
          <AgentModelPicker
            models={modelOptions}
            value={selectedModel ? agentModelKey(selectedModel) : ""}
            onValueChange={setModelChoice}
            compact
            triggerClassName="mr-auto max-w-[15rem]"
            disabled={!repository || modelOptions.length === 0}
            reasoning={{ efforts: reasoningEfforts, value: reasoningEffort, onValueChange: setReasoningChoice }}
          />
          {repository && branchesQuery.isPending ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="size-3 animate-spin" aria-hidden="true" />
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
    </NewThreadCanvas>
  );
}
