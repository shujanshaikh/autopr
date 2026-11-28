import { projectApi } from "@autopr/shared/web-api";
import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import {
  DEFAULT_THREAD_TITLE,
  projectCheckedOutBranch,
  threadUsesWorktree,
  type ThreadWorkspaceMode,
} from "@autopr/backend/convex/lib/threadWorktree";
import { Button } from "@autopr/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@autopr/ui/components/select";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@autopr/ui/components/tooltip";
import {
  useMutation as useReactMutation,
  useQuery as useReactQuery,
} from "@tanstack/react-query";
import { useAction, useConvexAuth, useMutation, useQuery } from "convex/react";
import type { FileUIPart } from "ai";
import {
  ArrowUp,
  CircleAlert,
  FolderGit2,
  GitFork,
  Hourglass,
  ImagePlus,
  Loader2,
  Play,
  Plus,
  Video,
  X,
} from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { nanoid } from "nanoid";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from "react";

import {
  usePromptImageUploadManager,
  type PromptImageUploadState,
} from "#/components/thread/prompt-image-uploads";
import { ModelConnectionNotice } from "#/components/model-connection-notice";
import { DaytonaEnvironmentDialog } from "#/components/thread/daytona-environment-view";
import type { CodexReasoningEffort } from "@autopr/backend/convex/lib/codexModels";
import {
  agentModelKey,
  selectAgentModel,
  selectAgentReasoningEffort,
} from "@autopr/backend/convex/lib/agentModels";
import { getProjectReasoningEfforts } from "@autopr/backend/convex/lib/projectSettings";
import { defaultBuildingModel } from "@autopr/backend/convex/lib/modelScorecard";
import { fetchJson } from "#/lib/fetch-json";
import { useGithubBranches } from "#/lib/github-branches";
import { useModelProviders } from "#/lib/model-providers";
import { useProjectSandboxBranchQuery } from "#/lib/project-sandbox-branch-query";
import { buildThreadStartNavigation, writeThreadPromptHandoff } from "#/lib/thread-start-navigation";
import { OpenGithubPullRequestDialog } from "#/components/github/open-pull-request-dialog";
import { ProjectAgentSettings } from "#/components/project-agent-settings";
import { AgentModelPicker } from "#/components/agent-model-picker";
import { BranchPicker, type BranchOption } from "#/components/branch-picker";
import { EnvironmentPicker } from "#/components/new-thread/environment-picker";
import { NewThreadCanvas } from "#/components/new-thread/new-thread-canvas";
import { ProjectPicker } from "#/components/new-thread/project-picker";
import { SetupAction } from "#/components/new-thread/setup-action";
import { ThreadStartPreview } from "#/components/thread/thread-start-preview";
import { useRepositoryDraft } from "#/components/new-thread/repository-draft";
import { useDeleteProject } from "#/components/workspace-shell";
import { resolvedSandboxProvider, sandboxProviderLabel } from "@autopr/config/sandbox-providers";

const quickActions = ["Summarize latest changes", "Review my latest PR", "Suggest a new feature", "Create a task for…"];

type SandboxRuntimeStatus = NonNullable<Doc<"projects">["sandboxRuntimeStatus"]>;

type ProjectPromptImage = {
  id: string;
  filename: string;
  mediaType: string;
  previewUrl: string;
  uploadState: PromptImageUploadState;
};

const EMPTY_BRANCHES: BranchOption[] = [];

const revokeObjectUrl = (url: string | undefined) => {
  if (url?.startsWith("blob:")) {
    URL.revokeObjectURL(url);
  }
};

function ThreadWorkspaceSelect({
  value,
  currentBranch,
  branchReadFailed,
  branchUnavailable,
  disabled,
  sandboxProviderName,
  onChange,
}: {
  value: ThreadWorkspaceMode;
  currentBranch: string;
  branchReadFailed: boolean;
  branchUnavailable: boolean;
  disabled: boolean;
  sandboxProviderName: string;
  onChange: (value: ThreadWorkspaceMode) => void;
}) {
  const isWorktree = value === "worktree";

  return (
    <Select value={value} onValueChange={(nextValue) => onChange(nextValue as ThreadWorkspaceMode)}>
      <SelectTrigger
        size="sm"
        className="h-7 max-w-[11rem] gap-1.5 border-none bg-transparent px-1.5 text-xs font-medium text-muted-foreground shadow-none transition-colors hover:bg-muted/65 hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-ring/45 data-[size=sm]:h-7 dark:bg-transparent dark:hover:bg-muted/65 [&_[data-slot=select-value]]:min-w-0 [&_svg:not([class*='size-'])]:size-3.5"
        disabled={disabled}
        aria-label="Thread workspace"
        title={branchUnavailable
          ? `Start the ${sandboxProviderName} sandbox to verify its checkout. Last known branch: ${currentBranch}.`
          : branchReadFailed
          ? `Showing cached branch ${currentBranch}; ${sandboxProviderName} could not be reached.`
          : `${sandboxProviderName} checkout: ${currentBranch}`}
      >
        {isWorktree ? (
          <GitFork className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
        ) : (
          <FolderGit2 className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <SelectValue>{isWorktree ? "Own machine" : "Shared machine"}</SelectValue>
      </SelectTrigger>
      <SelectContent
        align="start"
        alignItemWithTrigger={false}
        side="top"
        sideOffset={8}
        className="w-72 min-w-72 rounded-[var(--radius-lg)] p-1"
      >
        <SelectItem value="checkout" className="rounded-[var(--radius-md)] py-2 pr-7 pl-2">
          <div className="flex min-w-0 items-start gap-2">
            <FolderGit2 className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0">
              <span className="block text-xs font-medium">Shared machine</span>
              <span className="block truncate font-mono text-[10px] text-muted-foreground">
                Work on {currentBranch} in the project machine.
              </span>
            </span>
          </div>
        </SelectItem>
        <SelectItem value="worktree" className="rounded-[var(--radius-md)] py-2 pr-7 pl-2">
          <div className="flex min-w-0 items-start gap-2">
            <GitFork className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span className="min-w-0">
              <span className="block text-xs font-medium">Own machine</span>
              <span className="block text-[10px] text-muted-foreground">
                Its own machine and feature branch.
              </span>
            </span>
          </div>
        </SelectItem>
      </SelectContent>
    </Select>
  );
}

function ProjectOverviewPage() {
  const { projectId } = Route.useParams();
  const router = useRouter();
  const navigate = useNavigate();
  const { isAuthenticated } = useConvexAuth();
  const loadedProject = useQuery(api.projects.get, isAuthenticated ? { projectId } : "skip");
  const threads = useQuery(api.threads.listByProject, isAuthenticated ? { projectId } : "skip");
  const projects = useQuery(api.projects.list, isAuthenticated ? {} : "skip");
  const project = loadedProject === undefined
    ? projects?.find((entry) => entry.projectId === projectId)
    : loadedProject;
  const { addRepository } = useRepositoryDraft();
  const deleteProject = useDeleteProject();
  const userSettings = useQuery(api.userSettings.get, isAuthenticated ? {} : "skip");
  const modelProviders = useModelProviders(isAuthenticated);
  const { modelOptions } = modelProviders;
  const createThread = useMutation(api.threads.create);
  const getSandboxRuntimeStatus = useAction(api.projectActions.getSandboxRuntimeStatus);
  const startSandbox = useAction(api.projectActions.startSandbox);
  const stopSandbox = useAction(api.projectActions.stopSandbox);
  const [isCreatingThread, setIsCreatingThread] = useState(false);
  const [startingPrompt, setStartingPrompt] = useState<string>();
  const [isOpeningPullRequest, setIsOpeningPullRequest] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [selectedBranchOverride, setSelectedBranchOverride] = useState<string>();
  const [selectedModelChoice, setSelectedModelChoice] = useState<string | undefined>();
  const [workspaceModeChoice, setWorkspaceMode] = useState<ThreadWorkspaceMode>();
  const workspaceMode = workspaceModeChoice ?? project?.agentSettings?.workspaceMode ?? "checkout";
  const scorecards = useQuery(api.agentMetrics.scorecards, isAuthenticated && project?.agentSettings?.autoModel ? {} : "skip");
  const projectDefaultModel = defaultBuildingModel(project?.agentSettings, scorecards?.builder.recommended);
  const selectedModel = useMemo(() => {
    const requested = modelOptions.find((option) => option.key === selectedModelChoice);
    return selectAgentModel(modelOptions, requested ?? projectDefaultModel);
  }, [modelOptions, selectedModelChoice, projectDefaultModel]);
  const [selectedReasoningEffortChoice, setSelectedReasoningEffortChoice] = useState<CodexReasoningEffort>();
  const [demoEnabled, setDemoEnabled] = useState<boolean>();
  const demoRecordingExperimentEnabled = Boolean(userSettings?.demoRecordingExperimentEnabled && project?.agentSettings?.computerUseEnabled !== false);
  const selectedReasoningEfforts = useMemo(() => getProjectReasoningEfforts(selectedModel), [selectedModel]);
  const projectModel = project?.agentSettings?.model;
  const inheritedReasoning = projectModel && selectedModel && agentModelKey(projectModel) === agentModelKey(selectedModel)
    ? projectModel.reasoningEffort : undefined;
  const selectedReasoningEffort = selectAgentReasoningEffort(selectedModel, selectedReasoningEffortChoice ?? inheritedReasoning);
  const effectiveDemoEnabled = demoRecordingExperimentEnabled && (demoEnabled ?? project?.agentSettings?.demoEnabled ?? false);
  const [promptValue, setPromptValue] = useState("");
  const { prompt: handedOffPrompt } = Route.useSearch();
  const [sandboxRuntimeStatusOverride, setSandboxRuntimeStatusOverride] = useState<SandboxRuntimeStatus>();
  const [isTogglingSandbox, setIsTogglingSandbox] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!handedOffPrompt) return;
    setPromptValue(handedOffPrompt);
    textareaRef.current?.focus();
    void navigate({ to: "/project/$projectId", params: { projectId }, search: {}, replace: true });
  }, [handedOffPrompt, navigate, projectId]);
  const promptImageInputRef = useRef<HTMLInputElement>(null);
  const promptImageUploadPromisesRef = useRef<Map<string, Promise<FileUIPart>>>(null!);
  promptImageUploadPromisesRef.current ??= new Map<string, Promise<FileUIPart>>();
  const promptImagesRef = useRef<ProjectPromptImage[]>([]);
  const imageUploads = usePromptImageUploadManager();
  const [promptImages, setPromptImagesState] = useState<ProjectPromptImage[]>([]);

  const setPromptImages = useCallback((updater: SetStateAction<ProjectPromptImage[]>) => {
    const currentImages = promptImagesRef.current;
    const nextImages = typeof updater === "function" ? updater(currentImages) : updater;

    promptImagesRef.current = nextImages;
    setPromptImagesState(nextImages);
  }, []);

  const openThreads = threads?.filter((t) => t.isLive) ?? [];
  const checkoutOpenThreads = openThreads.filter((thread) => !threadUsesWorktree(thread));
  const sandboxBranchQuery = useProjectSandboxBranchQuery({
    projectId,
    enabled: Boolean(project && project.sandboxStatus === "ready"),
  });
  const metadataBranch = (project && projectCheckedOutBranch(project)) ?? "main";
  const currentBranch = sandboxBranchQuery.data?.branch
    ?? (sandboxBranchQuery.data?.detachedHead
      ? `detached@${sandboxBranchQuery.data.commitSha.slice(0, 7)}`
      : metadataBranch);
  const isReadingSandboxBranch = Boolean(
    project?.sandboxStatus === "ready" && !sandboxBranchQuery.data && sandboxBranchQuery.isFetching,
  );
  const sandboxBranchReadFailed = sandboxBranchQuery.isError;
  const sandboxBranchUnavailable = sandboxBranchQuery.data?.available === false;
  const selectedBranch =
    selectedBranchOverride && selectedBranchOverride !== currentBranch
      ? selectedBranchOverride
      : currentBranch;

  const branchesQuery = useGithubBranches(
    project ? { owner: project.repoOwner, name: project.repoName } : undefined,
    isAuthenticated,
  );

  const branches = branchesQuery.data?.branches ?? EMPTY_BRANCHES;
  const displayedBranches: BranchOption[] = branches.some((branch) => branch.name === currentBranch)
    ? branches
    : [{
        name: currentBranch,
        sha: sandboxBranchQuery.data?.commitSha ?? `local-${currentBranch}`,
        protected: false,
        localOnly: sandboxBranchQuery.data?.available === true
          && sandboxBranchQuery.data.branch === currentBranch,
      }, ...branches];
  const isLoadingBranches = branchesQuery.isPending && Boolean(project);
  const branchesError =
    branchesQuery.error instanceof Error
      ? branchesQuery.error.message
      : branchesQuery.isError
        ? "Could not load branches."
        : undefined;
  const sandboxBranchError = sandboxBranchQuery.error instanceof Error
    ? sandboxBranchQuery.error.message
    : undefined;
  const sandboxRuntimeStatusQuery = useReactQuery({
    queryKey: ["sandbox-runtime-status", projectId, project?.sandboxStatus],
    enabled: Boolean(project && project.sandboxStatus === "ready"),
    queryFn: () => getSandboxRuntimeStatus({ projectId, forceRefresh: true }),
  });

  const switchBranchMutation = useReactMutation({
    mutationFn: (branch: string) =>
      fetchJson<{ status: "ready" }>(projectApi(projectId, "/branch"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branch }),
      }),
    onMutate: () => {
      setError(undefined);
    },
    onError: (branchError) => {
      setSelectedBranchOverride(undefined);
      setError(branchError instanceof Error ? branchError.message : "Could not switch branches.");
    },
    onSuccess: async () => {
      await sandboxBranchQuery.refetch();
      setSelectedBranchOverride(undefined);
    },
  });

  const isSwitchingBranch = switchBranchMutation.isPending;
  const mutateSwitchBranch = switchBranchMutation.mutate;
  const displayedError = error ?? branchesError ?? sandboxBranchError;
  const refreshedSandboxRuntimeStatus = sandboxRuntimeStatusQuery.isError
    ? "unknown"
    : sandboxRuntimeStatusQuery.data?.status;
  const effectiveSandboxRuntimeStatus =
    sandboxRuntimeStatusOverride ?? refreshedSandboxRuntimeStatus ?? project?.sandboxRuntimeStatus;
  const isCheckingSandboxRuntime = sandboxRuntimeStatusQuery.isFetching;
  const isSandboxStarted = effectiveSandboxRuntimeStatus === "started";
  const modelConnectionIssue = project?.sandboxStatus === "ready" ? modelProviders.issue : undefined;
  const promptReady = Boolean(project && project.sandboxStatus === "ready" && modelProviders.connected && selectedModel);
  const promptControlsDisabled = !promptReady
    || isCreatingThread
    || !isSandboxStarted
    || isReadingSandboxBranch
    || sandboxBranchQuery.data?.detachedHead === true
    || sandboxBranchUnavailable;
  const promptWaitingOnSandbox = project?.sandboxStatus === "creating" || isReadingSandboxBranch;

  const removePromptImage = useCallback((id: string) => {
    setPromptImages((currentImages) => {
      const image = currentImages.find((candidate) => candidate.id === id);
      revokeObjectUrl(image?.previewUrl);

      return currentImages.filter((candidate) => candidate.id !== id);
    });
    promptImageUploadPromisesRef.current.delete(id);
  }, [setPromptImages]);

  const addPromptImages = useCallback((files: File[]) => {
    const imageFiles = files.filter((file) => file.type.startsWith("image/"));

    if (imageFiles.length === 0) {
      return;
    }

    for (const file of imageFiles) {
      const id = nanoid();
      const previewUrl = URL.createObjectURL(file);
      const filename = file.name || "Pasted image";
      const mediaType = file.type || "image/png";

      setPromptImages((currentImages) => [
        ...currentImages,
        {
          id,
          filename,
          mediaType,
          previewUrl,
          uploadState: { status: "uploading" },
        },
      ]);

      const uploadPromise = imageUploads.uploadImageFile(file)
        .then((part) => {
          setPromptImages((currentImages) => currentImages.map((image) => {
            if (image.id !== id) {
              return image;
            }

            revokeObjectUrl(image.previewUrl);

            return {
              ...image,
              previewUrl: part.url,
              uploadState: { status: "uploaded", part },
            };
          }));

          return part;
        })
        .catch((uploadError) => {
          const message = uploadError instanceof Error ? uploadError.message : "Image upload failed.";
          setPromptImages((currentImages) => currentImages.map((image) => (
            image.id === id
              ? {
                  ...image,
                  uploadState: { status: "error", error: message },
                }
              : image
          )));
          throw new Error(message);
        });

      promptImageUploadPromisesRef.current.set(id, uploadPromise);
      void uploadPromise.catch(() => undefined).finally(() => {
        promptImageUploadPromisesRef.current.delete(id);
      });
    }
  }, [imageUploads, setPromptImages]);

  const resolvePromptImages = useCallback(async () => {
    const images = promptImagesRef.current;

    return await Promise.all(images.map(async (image) => {
      if (image.uploadState.status === "uploaded") {
        return image.uploadState.part;
      }

      if (image.uploadState.status === "error") {
        throw new Error(image.uploadState.error);
      }

      const pendingUpload = promptImageUploadPromisesRef.current.get(image.id);
      if (pendingUpload) {
        return await pendingUpload;
      }

      throw new Error(`Image upload did not finish for ${image.filename}.`);
    }));
  }, []);

  const clearPromptImages = useCallback(() => {
    for (const image of promptImagesRef.current) {
      revokeObjectUrl(image.previewUrl);
    }

    promptImagesRef.current = [];
    promptImageUploadPromisesRef.current.clear();
    setPromptImagesState([]);
  }, []);

  const handlePromptImageInputChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    addPromptImages(Array.from(event.currentTarget.files ?? []));
    event.currentTarget.value = "";
  }, [addPromptImages]);

  const handlePromptPaste = useCallback((event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files: File[] = [];
    for (const item of event.clipboardData.items) {
      if (item.kind !== "file") {
        continue;
      }

      const file = item.getAsFile();
      if (file?.type.startsWith("image/")) {
        files.push(file);
      }
    }

    if (files.length === 0) {
      return;
    }

    event.preventDefault();
    addPromptImages(files);
  }, [addPromptImages]);

  useEffect(() => () => {
    for (const image of promptImagesRef.current) {
      revokeObjectUrl(image.previewUrl);
    }

    promptImagesRef.current = [];
    promptImageUploadPromisesRef.current.clear();
  }, []);

  useEffect(() => {
    if (
      selectedModelChoice &&
      modelProviders.modelsLoaded &&
      !modelOptions.some((option) => option.key === selectedModelChoice)
    ) {
      setSelectedModelChoice(undefined);
    }
  }, [modelProviders.modelsLoaded, modelOptions, selectedModelChoice]);

  const startThread = useCallback(async (initialPrompt?: string) => {
    if (!project || promptControlsDisabled) return;
    const prompt = (initialPrompt ?? promptValue).trim();
    setIsCreatingThread(true);
    if (prompt) setStartingPrompt(prompt);
    setError(undefined);
    try {
      const uploadedImages = initialPrompt === undefined ? await resolvePromptImages() : [];
      const threadId = await createThread({
        projectId,
        title: DEFAULT_THREAD_TITLE,
        demoEnabled: effectiveDemoEnabled,
        workspaceMode,
        agentProvider: selectedModel?.provider,
        agentModel: selectedModel?.modelId,
        agentReasoningEffort: selectedReasoningEffort,
      });
      if (uploadedImages.length > 0) {
        writeThreadPromptHandoff(threadId, { text: prompt, files: uploadedImages });
      }
      const navigation = buildThreadStartNavigation({
        projectId,
        threadId,
        prompt,
        provider: selectedModel?.provider,
        model: selectedModel?.modelId,
        reasoningEffort: selectedReasoningEffort,
      });
      await router.preloadRoute(navigation);
      navigate(navigation);
      if (initialPrompt === undefined) clearPromptImages();
    } catch (threadError) {
      setError(threadError instanceof Error ? threadError.message : "Could not create a thread.");
      setIsCreatingThread(false);
      setStartingPrompt(undefined);
    }
  }, [
    clearPromptImages,
    createThread,
    effectiveDemoEnabled,
    navigate,
    project,
    projectId,
    promptValue,
    promptControlsDisabled,
    resolvePromptImages,
    router,
    selectedModel,
    selectedReasoningEffort,
    workspaceMode,
  ]);

  const handlePromptSubmit = useCallback(
    (event: React.FormEvent) => {
      event.preventDefault();
      void startThread();
    },
    [startThread],
  );

  const toggleSandboxRuntime = useCallback(async () => {
    if (!project || project.sandboxStatus !== "ready" || isTogglingSandbox) {
      return;
    }

    setIsTogglingSandbox(true);
    setError(undefined);
    try {
      const result = isSandboxStarted
        ? await stopSandbox({ projectId })
        : await startSandbox({ projectId });
      setSandboxRuntimeStatusOverride(result.status);
      if (result.status === "started") {
        await sandboxBranchQuery.refetch();
      }
    } catch (sandboxError) {
      setError(sandboxError instanceof Error ? sandboxError.message : "Could not update the sandbox.");
    } finally {
      setIsTogglingSandbox(false);
    }
  }, [isSandboxStarted, isTogglingSandbox, project, projectId, sandboxBranchQuery.refetch, startSandbox, stopSandbox]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.cssText += `; height: auto; height: ${Math.min(el.scrollHeight, 200)}px;`;
  }, [promptValue]);

  const switchBranch = useCallback(async (branch: string) => {
    if (!project || branch === currentBranch) {
      setSelectedBranchOverride(undefined);
      return;
    }

    if (checkoutOpenThreads.length > 0) {
      const confirmed = window.confirm(
        `Switching branch changes the checkout used by ${checkoutOpenThreads.length} live shared-machine thread${checkoutOpenThreads.length === 1 ? "" : "s"}. Threads with their own machine are unaffected.`,
      );
      if (!confirmed) {
        setSelectedBranchOverride(undefined);
        return;
      }
    }

    setSelectedBranchOverride(branch);
    mutateSwitchBranch(branch);
  }, [checkoutOpenThreads.length, currentBranch, project, projectId, mutateSwitchBranch]);

  if (project === undefined) {
    return (
      <div className="grid flex-1 place-items-center">
        <div className="flex flex-col items-center gap-3 text-sm text-muted-foreground">
          <Loader2 className="size-5 animate-spin text-primary/50" aria-hidden="true" />
          <span className="font-mono text-xs tracking-wide">Loading project…</span>
        </div>
      </div>
    );
  }

  if (!project) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="border border-border px-6 py-5 text-sm text-muted-foreground">
          Project not found.
        </div>
      </div>
    );
  }

  if (startingPrompt !== undefined) {
    return <ThreadStartPreview prompt={startingPrompt} header={DEFAULT_THREAD_TITLE} />;
  }

  const sandboxReady = project.sandboxStatus === "ready";
  const branchIsChanging = isSwitchingBranch || project.branchSwitchStatus === "switching";
  const sandboxProviderName = sandboxProviderLabel(project.sandboxProvider);
  const showSandboxStartNotice = sandboxReady
    && !isSandboxStarted
    && !isCheckingSandboxRuntime
    && effectiveSandboxRuntimeStatus !== undefined;

  return (
    <>
      <NewThreadCanvas
        actions={(
          <>
            <DaytonaEnvironmentDialog projectId={projectId} disabled={!sandboxReady || isTogglingSandbox} />
            <ProjectAgentSettings projectId={projectId} repoFullName={project.repoFullName}
              settings={project.agentSettings} models={modelOptions}
              demoAvailable={Boolean(userSettings?.demoRecordingExperimentEnabled)} />
          </>
        )}
        toolbar={(
          <>
            <ProjectPicker projects={projects} activeProjectId={projectId} onAddRepository={addRepository} onDeleteProject={deleteProject} />
            <EnvironmentPicker
              provider={resolvedSandboxProvider(project.sandboxProvider)}
              runtimeStatus={sandboxReady ? effectiveSandboxRuntimeStatus : undefined}
              isBusy={isTogglingSandbox || isCheckingSandboxRuntime}
              canToggle={sandboxReady}
              onToggle={sandboxReady ? () => void toggleSandboxRuntime() : undefined}
            />
            {sandboxReady ? (
              <SetupAction disabled={promptControlsDisabled || branchIsChanging} onStart={(prompt) => void startThread(prompt)} />
            ) : null}
            <div className="ml-auto flex min-w-0 items-center">
              <BranchPicker
                variant="ghost"
                branches={displayedBranches}
                selectedBranch={selectedBranch}
                defaultBranch={project.defaultBranch}
                isLoading={isLoadingBranches}
                emptyLabel={currentBranch}
                disabled={!sandboxReady || isCreatingThread || threads === undefined}
                branchesDisabled={branchIsChanging || isLoadingBranches}
                status={branchIsChanging ? (
                  <Hourglass className="size-3 shrink-0 text-primary" aria-label="Switching branch" />
                ) : isReadingSandboxBranch ? (
                  <Loader2 className="size-3 shrink-0 animate-spin text-primary" aria-hidden="true" />
                ) : sandboxBranchReadFailed || sandboxBranchUnavailable ? (
                  <CircleAlert
                    className="size-3 shrink-0 text-amber-500"
                    aria-label={sandboxBranchUnavailable
                      ? "Sandbox is not running"
                      : "Could not verify the sandbox branch"}
                  />
                ) : null}
                onBranchChange={(branch) => void switchBranch(branch)}
                onOpenPullRequest={() => setIsOpeningPullRequest(true)}
              />
            </div>
          </>
        )}
        footer={(
          <div className="space-y-2 pt-3 empty:hidden">
            {showSandboxStartNotice ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-lg)] border border-border/70 bg-background/80 px-3 py-2 text-[13px] text-muted-foreground">
                <span>
                  {effectiveSandboxRuntimeStatus === "archived"
                    ? `The ${sandboxProviderName} sandbox is archived. Start it to send a prompt.`
                    : effectiveSandboxRuntimeStatus === "unknown"
                      ? `Could not reach the ${sandboxProviderName} sandbox. Start it to send a prompt.`
                      : `The ${sandboxProviderName} sandbox is stopped. Start it to send a prompt.`}
                </span>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void toggleSandboxRuntime()}
                  disabled={isTogglingSandbox}
                  className="h-7 gap-1.5 text-xs"
                >
                  {isTogglingSandbox ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : <Play className="size-3" aria-hidden="true" />}
                  Start sandbox
                </Button>
              </div>
            ) : null}
            {project.sandboxStatus === "creating" ? (
              <StatusBanner tone="progress">Creating sandbox and cloning repository. Threads unlock when ready.</StatusBanner>
            ) : null}
            {project.sandboxStatus === "failed" ? (
              <StatusBanner tone="error">
                <p>{project.sandboxError ?? "Sandbox creation failed."}</p>
                <Link to="/dashboard" className="mt-2 inline-flex text-foreground underline underline-offset-4">
                  Open latest project
                </Link>
              </StatusBanner>
            ) : null}
            {project.branchSwitchStatus === "switching" ? (
              <StatusBanner tone="progress">Switching branch and pulling latest changes…</StatusBanner>
            ) : null}
            {project.branchSwitchStatus === "failed" && project.branchSwitchError ? (
              <StatusBanner tone="error">{project.branchSwitchError}</StatusBanner>
            ) : null}
            {displayedError ? <StatusBanner tone="error">{displayedError}</StatusBanner> : null}
          </div>
        )}
      >
        <form onSubmit={handlePromptSubmit}>
          <input
            aria-label="Attach prompt images"
            ref={promptImageInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            disabled={promptControlsDisabled}
            onChange={handlePromptImageInputChange}
          />
          <div className="autopr-chat-composer overflow-hidden rounded-[var(--radius-xl)] border shadow-[0_12px_40px_-24px_rgb(0_0_0/0.45)]">
            <ModelConnectionNotice issue={modelConnectionIssue} className="rounded-t-[var(--radius-xl)] border-b-border/40 bg-transparent px-3.5" />
            {promptImages.length > 0 ? (
              <div className="flex flex-wrap gap-2 px-3.5 pt-3">
                {promptImages.map((image) => (
                  <div
                    key={image.id}
                    className="group/image relative size-14 overflow-hidden rounded-[var(--radius-md)] border border-border/50 bg-muted"
                  >
                    <img
                      alt={image.filename}
                      className="h-full w-full object-cover"
                      src={image.previewUrl}
                    />
                    {image.uploadState.status === "uploading" ? (
                      <output
                        aria-label="Image upload in progress"
                        className="absolute inset-0 grid place-items-center bg-background/70"
                      >
                        <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
                      </output>
                    ) : null}
                    {image.uploadState.status === "error" ? (
                      <output
                        aria-label="Image upload failed"
                        className="absolute inset-0 grid place-items-center bg-destructive/15 text-destructive"
                        title={image.uploadState.error}
                      >
                        <CircleAlert className="size-4" aria-hidden="true" />
                      </output>
                    ) : null}
                    <button
                      type="button"
                      aria-label={`Remove ${image.filename}`}
                      className="absolute right-1 top-1 inline-flex size-5 items-center justify-center rounded-full border border-border bg-background/90 text-muted-foreground opacity-0 shadow-none transition hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring group-hover/image:opacity-100"
                      disabled={promptControlsDisabled}
                      onClick={() => removePromptImage(image.id)}
                    >
                      <X className="size-3" aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            <div className={`px-4 ${promptImages.length > 0 ? "pt-2" : "pt-3.5"}`}>
              <textarea
                aria-label="Thread prompt"
                ref={textareaRef}
                value={promptValue}
                onChange={(e) => setPromptValue(e.target.value)}
                onPaste={handlePromptPaste}
                placeholder="Ask anything…"
                disabled={promptControlsDisabled && !promptWaitingOnSandbox}
                rows={2}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void startThread();
                  }
                }}
                className="w-full resize-none bg-transparent text-[14px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/60 disabled:cursor-not-allowed"
                style={{ minHeight: "52px", maxHeight: "200px" }}
              />
            </div>

            <div className="flex items-center justify-between gap-1.5 px-2 pb-2 pt-1">
              <div className="flex min-w-0 flex-wrap items-center gap-0.5">
                <DropdownMenu>
                  <DropdownMenuTrigger
                    disabled={promptControlsDisabled}
                    aria-label="Add to prompt"
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-md)] text-muted-foreground outline-none transition hover:bg-muted/65 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Plus className="size-4" aria-hidden="true" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent side="top" align="start" sideOffset={6} className="w-60 p-1">
                    <DropdownMenuItem onClick={() => promptImageInputRef.current?.click()}>
                      <ImagePlus aria-hidden="true" />
                      Add photos
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuGroup>
                      <DropdownMenuLabel>Start a thread</DropdownMenuLabel>
                      {quickActions.map((action) => (
                        <DropdownMenuItem
                          key={action}
                          onClick={() => {
                            setPromptValue(action);
                            void startThread(action);
                          }}
                        >
                          {action}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
                <AgentModelPicker
                  models={modelOptions}
                  value={selectedModel ? agentModelKey(selectedModel) : ""}
                  onValueChange={(value) => value && setSelectedModelChoice(value)}
                  compact
                  triggerClassName="max-w-[15rem]"
                  disabled={promptControlsDisabled || modelOptions.length === 0}
                  reasoning={{
                    efforts: selectedReasoningEfforts,
                    value: selectedReasoningEffort,
                    onValueChange: setSelectedReasoningEffortChoice,
                  }}
                />
                <ThreadWorkspaceSelect
                  value={workspaceMode}
                  currentBranch={currentBranch}
                  branchReadFailed={sandboxBranchReadFailed}
                  branchUnavailable={sandboxBranchUnavailable}
                  disabled={promptControlsDisabled}
                  sandboxProviderName={sandboxProviderName}
                  onChange={setWorkspaceMode}
                />
                {demoRecordingExperimentEnabled ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          role="switch"
                          aria-checked={effectiveDemoEnabled}
                          onClick={() => setDemoEnabled(!effectiveDemoEnabled)}
                          disabled={promptControlsDisabled}
                          className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-[var(--radius-pill)] px-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                            effectiveDemoEnabled
                              ? "text-primary hover:text-primary"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <Video className="size-3.5" aria-hidden="true" />
                          <span>Demo</span>
                        </button>
                      }
                    />
                    <TooltipContent side="top" align="start" className="max-w-64 rounded-[var(--radius-md)]">
                      {effectiveDemoEnabled
                        ? "Experimental: new threads will record a sandbox browser demo and may fail."
                        : "Allow the agent to record an experimental sandbox browser demo for new threads."}
                    </TooltipContent>
                  </Tooltip>
                ) : null}
              </div>
              <button
                type="submit"
                aria-label="Start thread"
                disabled={promptControlsDisabled}
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-primary text-primary-foreground shadow-none transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-30"
              >
                {isCreatingThread ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ArrowUp className="size-4" aria-hidden="true" />}
              </button>
            </div>
          </div>
        </form>
      </NewThreadCanvas>
      <OpenGithubPullRequestDialog
        projectId={projectId}
        open={isOpeningPullRequest}
        onOpenChange={setIsOpeningPullRequest}
      />
    </>
  );
}

function StatusBanner({ tone, children }: { tone: "progress" | "error"; children: ReactNode }) {
  return tone === "progress" ? (
    <div className="rounded-[var(--radius-lg)] border border-border/70 bg-background/80 px-3 py-2 text-[13px] text-muted-foreground">
      <Hourglass className="mr-2 inline size-3.5" aria-hidden="true" />
      {children}
    </div>
  ) : (
    <div role="alert" className="rounded-[var(--radius-lg)] border border-destructive/25 bg-[color:color-mix(in_srgb,var(--destructive)_5%,var(--background))] px-3 py-2 text-[13px] text-destructive">
      {children}
    </div>
  );
}

function ProjectOverviewRoute() {
  const { projectId } = Route.useParams();
  return <ProjectOverviewPage key={projectId} />;
}

export const Route = createFileRoute("/project/$projectId/")({
  component: ProjectOverviewRoute,
  validateSearch: (search: Record<string, unknown>): { prompt?: string } =>
    typeof search.prompt === "string" && search.prompt ? { prompt: search.prompt } : {},
});
