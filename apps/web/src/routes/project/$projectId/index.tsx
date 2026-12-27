import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import { DEFAULT_THREAD_TITLE, projectCheckedOutBranch } from "@autopr/backend/convex/lib/threadWorktree";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { useMutation, useQuery } from "convex/react";
import type { FileUIPart } from "ai";
import { ArrowUp, CircleAlert, Loader, PicturePlus, Plus, X } from "@autopr/ui/components/icons";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { nanoid } from "nanoid";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type SetStateAction,
} from "react";

import {
  uploadDetail,
  usePromptImageUploadManager,
  type PromptImageUploadState,
} from "#/components/thread/prompt-image-uploads";
import { VideoAttachmentCard } from "#/components/thread/video-attachment";
import { isPromptAttachment, isVideo, PROMPT_ATTACHMENT_ACCEPT } from "@autopr/shared/prompt-file-part";
import { MobileSidebarTrigger } from "#/components/mobile-sidebar-trigger";
import { ModelConnectionNotice } from "#/components/model-connection-notice";
import { storedModelSelection, type ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import {
  agentModelKey,
  selectAgentModel,
  selectAgentReasoningEffort,
} from "@autopr/backend/convex/lib/agentModels";
import type { GithubOAuthBranch } from "#/lib/github-api";
import { useGithubBranches } from "#/lib/github-branches";
import { useModelProviders } from "#/lib/model-providers";
import { useProjects } from "#/lib/projects";
import { useSignedIn } from "#/lib/signed-in";
import { buildThreadStartNavigation, writeThreadPromptHandoff } from "#/lib/thread-start-navigation";
import { OpenGithubPullRequestDialog } from "#/components/github/open-pull-request-dialog";
import { revokeObjectUrl } from "#/components/ai-elements/prompt-input";
import { AgentModelPicker } from "#/components/agent-model-picker";
import { BranchPicker } from "#/components/branch-picker";
import { BranchModeToggle } from "#/components/new-thread/branch-mode-toggle";
import { EnvironmentPicker } from "#/components/new-thread/environment-picker";
import { NewThreadCanvas } from "#/components/new-thread/new-thread-canvas";
import { ProjectPicker } from "#/components/new-thread/project-picker";
import { SetupAction } from "#/components/new-thread/setup-action";
import { useSkillPicker } from "#/components/skill-picker";
import { ThreadStartPreview } from "#/components/thread/thread-start-preview";
import { useRepositoryDraft } from "#/components/new-thread/repository-draft";
import { useDeleteProject } from "#/components/workspace-shell";

const quickActions = ["Summarize latest changes", "Review my latest PR", "Suggest a new feature", "Create a task for…"];

type ProjectPromptImage = {
  id: string;
  filename: string;
  mediaType: string;
  previewUrl: string;
  uploadState: PromptImageUploadState;
};

const EMPTY_BRANCHES: GithubOAuthBranch[] = [];

function ProjectOverviewPage() {
  const { projectId } = Route.useParams();
  const router = useRouter();
  const navigate = useNavigate();
  const isAuthenticated = useSignedIn();
  const { projects, project, saved } = useProjectRecord(projectId, isAuthenticated);
  const { addRepository } = useRepositoryDraft();
  const deleteProject = useDeleteProject();
  const modelProviders = useModelProviders(isAuthenticated);
  const { modelOptions } = modelProviders;
  const createThread = useMutation(api.threads.create);
  const [isCreatingThread, setIsCreatingThread] = useState(false);
  const [startingPrompt, setStartingPrompt] = useState<string>();
  const [startingWithAttachments, setStartingWithAttachments] = useState(false);
  const [isOpeningPullRequest, setIsOpeningPullRequest] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [selectedBranchChoice, setSelectedBranch] = useState<string>();
  const [continueOnBranch, setContinueOnBranch] = useState(false);
  const [selectedModelChoice, setSelectedModelChoice] = useState<string | undefined>();
  const {
    selectedModel,
    setSelectedReasoningEffortChoice,
    selectedReasoningEfforts,
    selectedReasoningEffort,
  } = useProjectModelSelection({
    project,
    modelOptions,
    selectedModelChoice,
  });
  const [promptValue, setPromptValue] = useState("");
  const { prompt: handedOffPrompt } = Route.useSearch();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [appliedHandedOffPrompt, setAppliedHandedOffPrompt] = useState<string>();
  if (handedOffPrompt !== appliedHandedOffPrompt) {
    setAppliedHandedOffPrompt(handedOffPrompt);
    if (handedOffPrompt) setPromptValue(handedOffPrompt);
  }
  useEffect(() => {
    if (!handedOffPrompt) return;
    textareaRef.current?.focus();
    void navigate({ to: "/project/$projectId", params: { projectId }, search: {}, replace: true });
  }, [handedOffPrompt, navigate, projectId]);
  const skillPicker = useSkillPicker({ projectId, value: promptValue, onValueChange: setPromptValue, textareaRef });
  const {
    promptImageInputRef,
    promptImages,
    removePromptImage,
    resolvePromptImages,
    clearPromptImages,
    handlePromptImageInputChange,
    handlePromptPaste,
  } = usePromptImages();
  const { currentBranch, selectedBranch, branches, isLoadingBranches, branchesError } = useProjectBranches(
    project,
    isAuthenticated,
    selectedBranchChoice,
  );
  const displayedError = error ?? branchesError;
  const modelConnectionIssue = modelProviders.issue;
  const promptReady = Boolean(project && !saved && modelProviders.connected && selectedModel);
  const promptControlsDisabled = !promptReady || isCreatingThread;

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
    if (prompt) {
      setStartingPrompt(prompt);
      setStartingWithAttachments(initialPrompt === undefined);
    }
    setError(undefined);
    try {
      const uploadedImages = initialPrompt === undefined ? await resolvePromptImages() : [];
      const threadId = await createThread({
        projectId,
        title: DEFAULT_THREAD_TITLE,
        baseBranch: selectedBranch,
        continueOnBranch,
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
      setStartingWithAttachments(false);
    }
  }, [
    clearPromptImages,
    continueOnBranch,
    createThread,
    navigate,
    project,
    projectId,
    promptValue,
    promptControlsDisabled,
    resolvePromptImages,
    router,
    selectedModel,
    selectedReasoningEffort,
    selectedBranch,
  ]);

  const handlePromptSubmit = useCallback(
    (event: React.FormEvent) => {
      event.preventDefault();
      void startThread();
    },
    [startThread],
  );

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.cssText += `; height: auto; height: ${Math.min(el.scrollHeight, 200)}px;`;
  }, [promptValue]);

  if (!project) return <ProjectUnavailable loading={project === undefined} />;

  if (startingPrompt !== undefined) {
    return (
      <ThreadStartPreview
        prompt={startingPrompt}
        attachments={startingWithAttachments
          ? promptImages.map((image) => ({
              id: image.id,
              filename: image.filename,
              mediaType: image.mediaType,
              url: image.previewUrl,
            }))
          : undefined}
        header={DEFAULT_THREAD_TITLE}
      />
    );
  }

  return (
    <>
      <NewThreadCanvas
        heading={{ kicker: project.repoFullName, title: "What should we build next?" }}
        toolbar={(
          <>
            <ProjectPicker projects={projects} activeProjectId={projectId} onAddRepository={addRepository} onDeleteProject={deleteProject} />
            <EnvironmentPicker />
            <SetupAction disabled={promptControlsDisabled} onStart={(prompt) => void startThread(prompt)} />
            <div className="ml-auto flex min-w-0 items-center">
              <BranchPicker
                variant="ghost"
                branches={branches}
                selectedBranch={selectedBranch}
                defaultBranch={project.defaultBranch}
                isLoading={isLoadingBranches}
                emptyLabel={currentBranch}
                disabled={isCreatingThread}
                onBranchChange={setSelectedBranch}
                onOpenPullRequest={() => setIsOpeningPullRequest(true)}
              />
            </div>
          </>
        )}
        footer={(
          <div className="space-y-2 pt-3 empty:hidden">
            {displayedError ? <ErrorBanner>{displayedError}</ErrorBanner> : null}
          </div>
        )}
      >
        <form onSubmit={handlePromptSubmit}>
          <input
            aria-label="Attach prompt images and videos"
            ref={promptImageInputRef}
            type="file"
            accept={PROMPT_ATTACHMENT_ACCEPT}
            multiple
            className="hidden"
            disabled={promptControlsDisabled}
            onChange={handlePromptImageInputChange}
          />
          <div className="autopr-chat-composer overflow-hidden rounded-[var(--radius-xl)] border shadow-[0_12px_40px_-24px_rgb(0_0_0/0.45)]">
            <ModelConnectionNotice issue={modelConnectionIssue} className="rounded-t-[var(--radius-xl)] border-b-border/40 bg-transparent px-3.5" />
            <PromptImageStrip images={promptImages} disabled={promptControlsDisabled} onRemove={removePromptImage} />

            <div className={`relative px-4 ${promptImages.length > 0 ? "pt-2" : "pt-3.5"}`}>
              {skillPicker.menu}
              <textarea
                aria-label="Thread prompt"
                ref={textareaRef}
                value={promptValue}
                onChange={(e) => setPromptValue(e.target.value)}
                onPaste={handlePromptPaste}
                placeholder="Ask anything…"
                disabled={isCreatingThread}
                rows={2}
                {...skillPicker.textareaProps}
                onKeyDown={(e) => {
                  skillPicker.textareaProps.onKeyDown(e);
                  if (e.defaultPrevented) return;
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void startThread();
                  }
                }}
                className="w-full resize-none bg-transparent text-[length:calc(14px*var(--chat-text-scale))] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/60 disabled:cursor-not-allowed"
                style={{ minHeight: "52px", maxHeight: "200px" }}
              />
            </div>

            <ComposerControls
              disabled={promptControlsDisabled}
              isCreatingThread={isCreatingThread}
              models={modelOptions}
              selectedModel={selectedModel}
              onModelChange={(value) => value && setSelectedModelChoice(value)}
              reasoning={{
                efforts: selectedReasoningEfforts,
                value: selectedReasoningEffort,
                onValueChange: setSelectedReasoningEffortChoice,
              }}
              branchMode={(
                <BranchModeToggle
                  branch={selectedBranch}
                  continueOnBranch={continueOnBranch}
                  disabled={promptControlsDisabled}
                  onChange={setContinueOnBranch}
                />
              )}
              onAddPhotos={() => promptImageInputRef.current?.click()}
              onQuickAction={(action) => {
                setPromptValue(action);
                void startThread(action);
              }}
            />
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

function useProjectRecord(projectId: string, isAuthenticated: boolean) {
  const loadedProject = useQuery(api.projects.get, isAuthenticated ? { projectId } : "skip");
  const { projects, live } = useProjects();
  const project = loadedProject === undefined
    ? projects?.find((entry) => entry.projectId === projectId)
    : loadedProject;
  return { projects, project, saved: loadedProject === undefined && !live };
}

function useProjectModelSelection({
  project,
  modelOptions,
  selectedModelChoice,
}: {
  project: ReturnType<typeof useProjectRecord>["project"];
  modelOptions: ReturnType<typeof useModelProviders>["modelOptions"];
  selectedModelChoice: string | undefined;
}) {
  const projectDefaultModel = storedModelSelection(project?.agentSettings?.model);
  const selectedModel = useMemo(() => {
    const requested = modelOptions.find((option) => option.key === selectedModelChoice);
    return selectAgentModel(modelOptions, requested ?? projectDefaultModel);
  }, [modelOptions, selectedModelChoice, projectDefaultModel]);
  const [selectedReasoningEffortChoice, setSelectedReasoningEffortChoice] = useState<ReasoningEffort>();
  const selectedReasoningEfforts = selectedModel?.reasoningEfforts ?? [];
  const inheritedReasoning = projectDefaultModel && selectedModel && agentModelKey(projectDefaultModel) === agentModelKey(selectedModel)
    ? projectDefaultModel.reasoningEffort : undefined;
  const selectedReasoningEffort = selectAgentReasoningEffort(selectedModel, selectedReasoningEffortChoice ?? inheritedReasoning);

  return {
    selectedModel,
    setSelectedReasoningEffortChoice,
    selectedReasoningEfforts,
    selectedReasoningEffort,
  };
}

function usePromptImages() {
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

  const removePromptImage = useCallback((id: string) => {
    setPromptImages((currentImages) => {
      const image = currentImages.find((candidate) => candidate.id === id);
      revokeObjectUrl(image?.previewUrl);

      return currentImages.filter((candidate) => candidate.id !== id);
    });
    promptImageUploadPromisesRef.current.delete(id);
  }, [setPromptImages]);

  const addPromptImages = useCallback((files: File[]) => {
    const imageFiles = files.filter((file) => isPromptAttachment(file.type));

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

      const onProgress = (progress: number) => setPromptImages((currentImages) => currentImages.map((image) => (
        image.id === id ? { ...image, uploadState: { status: "uploading", progress } } : image
      )));
      const uploadPromise = imageUploads.uploadImageFile(file, onProgress)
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
          const message = uploadError instanceof Error ? uploadError.message : "Upload failed.";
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
      if (file && isPromptAttachment(file.type)) {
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

  return {
    promptImageInputRef,
    promptImages,
    removePromptImage,
    resolvePromptImages,
    clearPromptImages,
    handlePromptImageInputChange,
    handlePromptPaste,
  };
}

function useProjectBranches(project: ReturnType<typeof useProjectRecord>["project"], isAuthenticated: boolean, selectedBranchChoice: string | undefined) {
  const currentBranch = (project && projectCheckedOutBranch(project)) ?? "main";
  const selectedBranch = selectedBranchChoice ?? currentBranch;

  const branchesQuery = useGithubBranches(
    project ? { owner: project.repoOwner, name: project.repoName } : undefined,
    isAuthenticated,
  );

  const branches = branchesQuery.data?.branches ?? EMPTY_BRANCHES;
  const isLoadingBranches = branchesQuery.isPending && Boolean(project);
  const branchesError =
    branchesQuery.error instanceof Error
      ? branchesQuery.error.message
      : branchesQuery.isError
        ? "Could not load branches."
        : undefined;
  return { currentBranch, selectedBranch, branches, isLoadingBranches, branchesError };
}

function ProjectUnavailable({ loading }: { loading: boolean }) {
  return (
    <>
      <MobileSidebarTrigger className="flex h-14 items-center pl-1.5" />
      {loading ? (
        <div className="grid flex-1 place-items-center">
          <div className="flex flex-col items-center gap-3 text-sm text-muted-foreground">
            <Loader className="size-5 animate-spin text-primary/50" aria-hidden="true" />
            <span className="font-mono text-xs tracking-wide">Loading project…</span>
          </div>
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center">
          <div className="border border-border px-6 py-5 text-sm text-muted-foreground">
            Project not found.
          </div>
        </div>
      )}
    </>
  );
}

function PromptImageStrip({
  images,
  disabled,
  onRemove,
}: {
  images: ProjectPromptImage[];
  disabled: boolean;
  onRemove: (id: string) => void;
}) {
  if (images.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2 px-3.5 pt-3">
      {images.map((image) => isVideo(image.mediaType) ? (
        <VideoAttachmentCard
          key={image.id}
          filename={image.filename}
          url={image.previewUrl}
          detail={uploadDetail(image.uploadState, image.filename, image.mediaType)}
        >
          <button
            type="button"
            aria-label={`Remove ${image.filename}`}
            className="absolute right-1 top-1 inline-flex size-5 items-center justify-center rounded-full border border-border bg-background/90 text-muted-foreground opacity-0 shadow-none transition hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring group-hover/video:opacity-100"
            disabled={disabled}
            onClick={() => onRemove(image.id)}
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </VideoAttachmentCard>
      ) : (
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
              <Loader className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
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
            disabled={disabled}
            onClick={() => onRemove(image.id)}
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}

function ComposerControls({
  disabled,
  isCreatingThread,
  models,
  selectedModel,
  onModelChange,
  reasoning,
  branchMode,
  onAddPhotos,
  onQuickAction,
}: {
  disabled: boolean;
  isCreatingThread: boolean;
  models: ComponentProps<typeof AgentModelPicker>["models"];
  selectedModel: ReturnType<typeof selectAgentModel>;
  onModelChange: (value: string) => void;
  reasoning: ComponentProps<typeof AgentModelPicker>["reasoning"];
  branchMode: ReactNode;
  onAddPhotos: () => void;
  onQuickAction: (action: string) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-1.5 px-2 pb-2 pt-1">
      <div className="flex min-w-0 flex-wrap items-center gap-0.5">
        <DropdownMenu>
          <DropdownMenuTrigger
            disabled={disabled}
            aria-label="Add to prompt"
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-md)] text-muted-foreground outline-none transition hover:bg-muted/65 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Plus className="size-4" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" sideOffset={6} className="w-60 p-1">
            <DropdownMenuItem onClick={onAddPhotos}>
              <PicturePlus aria-hidden="true" />
              Add photos & videos
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Start a thread</DropdownMenuLabel>
              {quickActions.map((action) => (
                <DropdownMenuItem
                  key={action}
                  onClick={() => onQuickAction(action)}
                >
                  {action}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <AgentModelPicker
          models={models}
          value={selectedModel ? agentModelKey(selectedModel) : ""}
          onValueChange={onModelChange}
          compact
          triggerClassName="max-w-[15rem]"
          disabled={disabled || models.length === 0}
          reasoning={reasoning}
        />
        {branchMode}
      </div>
      <button
        type="submit"
        aria-label="Start thread"
        disabled={disabled}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-primary text-primary-foreground shadow-none transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-30"
      >
        {isCreatingThread ? <Loader className="size-4 animate-spin" aria-hidden="true" /> : <ArrowUp className="size-4" aria-hidden="true" />}
      </button>
    </div>
  );
}

function ErrorBanner({ children }: { children: ReactNode }) {
  return (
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
