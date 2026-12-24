import { threadApi } from "@autopr/shared/web-api";
import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { Button } from "@autopr/ui/components/button";
import { ButtonGroup } from "@autopr/ui/components/button-group";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@autopr/ui/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { Textarea } from "@autopr/ui/components/textarea";
import { cn } from "@autopr/ui/lib/utils";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useQuery } from "convex/react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Download,
  ExternalLink,
  GitBranch,
  GitCommit,
  GitPullRequest,
  Loader,
  X,
} from "@autopr/ui/components/icons";
import type { ElementType } from "react";
import { useMemo, useState } from "react";

import { GitHubLogo } from "#/components/icons/github-logo";
import { ThreadGitOperationProgress } from "#/components/thread/thread-git-operation-progress";
import { fetchJson } from "#/lib/fetch-json";
import {
  resolveThreadGitActions,
  threadGitActionLabels,
  threadGitActions,
  type ThreadGitAction,
} from "@autopr/backend/convex/lib/threadGitActions";
import {
  threadGitMutationKey,
  threadGitStatusQueryKey,
  useThreadGitStatus,
} from "#/lib/thread-git-status-query";

interface ThreadCommitButtonProps {
  projectId: string;
  threadId: string;
  disabled?: boolean;
  gitStatusEnabled: boolean;
}

type GitActionVariables = {
  action: Exclude<ThreadGitAction, "view_pr">;
  operationId?: string;
  commitMessage?: string;
};

type GitActionResponse = {
  operationId?: string;
  status?: Doc<"gitOperations">["status"] | "updated";
  branch?: string;
  commitSha?: string;
  commitMessage?: string;
  url?: string;
  number?: number;
};

type ThreadCommitState = {
  gitStatus?: ThreadGitStatus;
  gitStatusInvalidatedAt?: number;
};

const actionIcons = {
  commit: GitCommit,
  commit_push: GitHubLogo,
  push: GitHubLogo,
  pull: Download,
  create_pr: GitPullRequest,
  push_create_pr: GitHubLogo,
  commit_push_create_pr: GitHubLogo,
  view_pr: ExternalLink,
} satisfies Record<ThreadGitAction, ElementType>;

const pendingLabels: Record<GitActionVariables["action"], string> = {
  commit: "Committing changes…",
  commit_push: "Committing and pushing changes…",
  push: "Pushing local commits…",
  pull: "Updating branch…",
  create_pr: "Creating the pull request…",
  push_create_pr: "Pushing and creating the pull request…",
  commit_push_create_pr: "Committing, pushing, and creating the pull request…",
};

const successLabels: Record<NonNullable<GitActionResponse["status"]>, string> = {
  updated: "Branch updated",
  running: "Git operation running",
  succeeded: "Git operation completed",
  failed: "Git operation failed",
};

const busyLabels: Record<GitActionVariables["action"], string> = {
  commit: "Committing…",
  commit_push: "Pushing…",
  push: "Pushing…",
  pull: "Updating…",
  create_pr: "Creating PR…",
  push_create_pr: "Creating PR…",
  commit_push_create_pr: "Creating PR…",
};

function plural(count: number, noun: string, suffix = "") {
  return `${count}${suffix} ${noun}${count === 1 ? "" : "s"}`;
}

export function nextStepButton(action: ThreadGitAction | null, status: ThreadGitStatus | undefined, fallbackLabel: string) {
  const files = status ? plural(status.changedFiles.length, "file", status.changedFilesTruncated ? "+" : "") : undefined;
  const unpushed = status?.hasUpstream ? status.aheadCount : status?.aheadOfBaseCount;
  const commits = unpushed ? plural(unpushed, "commit") : undefined;
  switch (action) {
    case "commit_push_create_pr":
      return { label: "Create PR", detail: files, tone: "ship" as const };
    case "commit_push":
      return { label: "Push to PR", detail: files, tone: "ship" as const };
    case "commit":
      return { label: "Commit", detail: files, tone: "ship" as const };
    case "push_create_pr":
      return { label: "Create PR", detail: commits, tone: "ship" as const };
    case "push":
      return { label: "Push to PR", detail: status?.hasUpstream ? commits : undefined, tone: "ship" as const };
    case "create_pr":
      return { label: "Create PR", detail: undefined, tone: "ship" as const };
    case "pull":
      return { label: "Update branch", detail: `${status?.behindCount ?? 0} behind`, tone: "ship" as const };
    case "view_pr":
      return { label: status?.pullRequest ? `PR #${status.pullRequest.number}` : "View PR", detail: undefined, tone: "quiet" as const };
    default:
      return { label: fallbackLabel, detail: undefined, tone: "idle" as const };
  }
}

function shortSha(value: string | undefined) {
  return value ? value.slice(0, 7) : undefined;
}

type GitOperation = Doc<"gitOperations">;
type CommitDialogAction = Exclude<ThreadGitAction, "view_pr">;
type ThreadGitActionResolution = ReturnType<typeof resolveThreadGitActions>;

function selectActiveOperation(latestOperation: GitOperation | null | undefined, activeOperationId: string | undefined) {
  return latestOperation && (
    latestOperation.operationId === activeOperationId ||
    (!activeOperationId && latestOperation.status !== "succeeded")
  ) ? latestOperation : undefined;
}

function primaryButtonModel(resolution: ThreadGitActionResolution, status: ThreadGitStatus | undefined, disabled: boolean, busy: boolean) {
  const primaryAvailability = resolution.primaryAction
    ? resolution.actions[resolution.primaryAction]
    : { enabled: false, reason: resolution.primaryReason };
  const primaryDisabled = disabled || busy || !primaryAvailability.enabled;
  const PrimaryIcon = resolution.primaryAction ? actionIcons[resolution.primaryAction] : GitBranch;
  const primaryTitle = disabled
    ? "Git actions are unavailable while this thread is loading."
    : primaryAvailability.reason || resolution.primaryLabel;
  const nextStep = nextStepButton(resolution.primaryAction, status, resolution.primaryLabel);
  const shipTone = nextStep.tone === "ship" && !primaryDisabled;
  const primaryAriaLabel = [nextStep.label, nextStep.detail].filter(Boolean).join(", ")
    + (nextStep.label === resolution.primaryLabel ? "" : ` (${resolution.primaryLabel})`);
  return { primaryDisabled, PrimaryIcon, primaryTitle, nextStep, shipTone, primaryAriaLabel };
}

function hasOperationActivity(operation: GitOperation | undefined, busy: boolean, result: GitActionResponse | undefined, error: string | undefined) {
  return Boolean(operation || busy || result || error);
}

function progressTitleFor(operation: GitOperation | undefined, error: string | undefined, result: GitActionResponse | undefined, progressAction: CommitDialogAction | null | undefined) {
  if (operation?.status === "failed" || error) return "GitHub action failed";
  if (operation?.status === "succeeded" || result) {
    return progressAction && (progressAction === "commit" || progressAction === "pull")
      ? "Git action complete"
      : "GitHub action complete";
  }
  return progressAction ? pendingLabels[progressAction] : "Working with GitHub…";
}

type PrimaryGitActionButtonProps = {
  model: ReturnType<typeof primaryButtonModel>;
  busy: boolean;
  busyAction?: CommitDialogAction;
  onClick: () => void;
};

function PrimaryGitActionButton({ model, busy, busyAction, onClick }: PrimaryGitActionButtonProps) {
  const { primaryDisabled, PrimaryIcon, primaryTitle, nextStep, shipTone, primaryAriaLabel } = model;
  const shownBusyAction = busy && busyAction ? busyAction : undefined;
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={primaryDisabled}
      aria-label={shownBusyAction ? pendingLabels[shownBusyAction] : primaryAriaLabel}
      title={primaryTitle}
      onClick={onClick}
      className={cn(
        "h-9 gap-1.5 rounded-l-[10px] border px-2.5 text-[13px] font-medium lg:h-8 lg:rounded-l-[8px] lg:px-3",
        shipTone
          ? "border-foreground bg-foreground text-background hover:bg-foreground/90 hover:text-background disabled:opacity-60"
          : "border-[color:var(--project-strong-line)] font-normal text-foreground/90 hover:bg-[color:var(--project-panel-soft)] hover:text-foreground",
        nextStep.tone === "idle" && "text-muted-foreground",
      )}
    >
      {busy ? (
        <Loader className="size-3.5 animate-spin" aria-hidden />
      ) : (
        <PrimaryIcon className="hidden size-3.5 sm:block" aria-hidden />
      )}
      {shownBusyAction ? busyLabels[shownBusyAction] : nextStep.label}
      {!busy && nextStep.detail ? (
        <span className={cn("font-normal tabular-nums", shipTone ? "text-background/60" : "text-muted-foreground")}>
          {nextStep.detail}
        </span>
      ) : null}
    </Button>
  );
}

function GitActionMenuItem({ action, availability, onRunAction }: { action: ThreadGitAction; availability: ThreadGitActionResolution["actions"][ThreadGitAction]; onRunAction: (action: ThreadGitAction) => void }) {
  const ActionIcon = actionIcons[action];
  return (
    <DropdownMenuItem
      disabled={!availability.enabled}
      title={availability.reason}
      onClick={() => onRunAction(action)}
      className="items-start py-2.5"
    >
      <ActionIcon className="mt-0.5 size-3.5" aria-hidden />
      <span className="min-w-0">
        <span className="block text-sm">{threadGitActionLabels[action]}</span>
        {availability.reason ? (
          <span className="mt-0.5 block whitespace-normal text-[11px] leading-snug text-muted-foreground">
            {availability.reason}
          </span>
        ) : null}
      </span>
    </DropdownMenuItem>
  );
}

function GitActionMenu({ resolution, disabled, shipTone, onRunAction }: { resolution: ThreadGitActionResolution; disabled: boolean; shipTone: boolean; onRunAction: (action: ThreadGitAction) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={disabled}
            aria-label="Choose Git action"
            title="Choose a Git action"
            className={cn(
              "h-9 w-8 rounded-r-[10px]! border border-l-0 lg:h-8 lg:w-7 lg:rounded-r-[8px]!",
              shipTone
                ? "border-l! border-foreground border-l-background/25 bg-foreground text-background/75 hover:bg-foreground/90 hover:text-background aria-expanded:bg-foreground/90"
                : "border-[color:var(--project-strong-line)] text-muted-foreground hover:bg-[color:var(--project-panel-soft)] hover:text-foreground aria-expanded:bg-[color:var(--project-panel-soft)]",
            )}
          >
            <ChevronDown className="size-3" aria-hidden />
          </Button>
        }
      />
      <DropdownMenuContent align="end" className="w-72">
        {threadGitActions.map((action) => (
          <GitActionMenuItem key={action} action={action} availability={resolution.actions[action]} onRunAction={onRunAction} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type GitActionDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCancel: () => void;
  activeAction: CommitDialogAction | null | undefined;
  dialogAction: CommitDialogAction | null;
  commitMessageDraft: string;
  onCommitMessageChange: (value: string) => void;
  onSubmitCommit: () => void;
};

function GitActionDialog({ open, onOpenChange, onCancel, activeAction, dialogAction, commitMessageDraft, onCommitMessageChange, onSubmitCommit }: GitActionDialogProps) {
  const isCommitDialog = dialogAction === "commit" || dialogAction === "commit_push";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 border-border bg-background p-0 sm:max-w-[420px]">
        <DialogHeader className="border-b border-border px-5 pb-3 pt-4">
          <DialogTitle className="flex items-center gap-2 text-sm font-medium text-foreground">
            {activeAction ? (() => {
              const DialogIcon = actionIcons[activeAction];
              return <DialogIcon className="size-4 text-primary" aria-hidden />;
            })() : null}
            {activeAction ? threadGitActionLabels[activeAction] : "Git action"}
          </DialogTitle>
          <DialogDescription className="mt-1 text-xs text-muted-foreground">
            {isCommitDialog
              ? "Add an optional commit message, or leave it blank to generate one."
              : activeAction
                ? pendingLabels[activeAction]
                : "Manage this thread branch."}
          </DialogDescription>
        </DialogHeader>

        <div className="px-5 py-4">
          {isCommitDialog ? (
            <Textarea
              aria-label="Commit message"
              value={commitMessageDraft}
              maxLength={500}
              rows={4}
              placeholder="Commit message (leave blank to generate)…"
              onChange={(event) => onCommitMessageChange(event.target.value)}
              className="min-h-24 resize-none bg-muted/20 text-sm leading-relaxed placeholder:text-muted-foreground/75"
            />
          ) : null}
        </div>

        <DialogFooter className="flex-row items-center justify-end gap-2 border-t border-border px-5 py-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onCancel}
          >
            Cancel
          </Button>
          {isCommitDialog ? (
            <Button type="button" size="sm" onClick={onSubmitCommit}>
              {dialogAction === "commit_push" ? (
                <GitHubLogo className="size-3.5" aria-hidden />
              ) : null}
              {dialogAction === "commit_push" ? "Commit & push" : "Commit"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function GitOperationResultCard({ result }: { result: GitActionResponse }) {
  return (
    <div className="relative overflow-hidden rounded-sm border border-primary/20 bg-primary/[0.04]" role="status">
      <div className="absolute inset-y-0 left-0 w-[3px] bg-primary" />
      <div className="py-3 pl-5 pr-4">
        <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Check className="size-3.5 text-primary" aria-hidden />
          {result.status ? successLabels[result.status] : "Git operation completed"}
        </p>
        {result.commitMessage ? (
          <p className="mt-1.5 break-words text-xs leading-relaxed text-muted-foreground">
            {result.commitMessage}
          </p>
        ) : null}
        <div className="mt-3 flex flex-wrap items-center gap-3">
          {shortSha(result.commitSha) ? (
            <span className="rounded-sm border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground">
              {shortSha(result.commitSha)}
            </span>
          ) : null}
          {result.url ? (
            <a
              href={result.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[10px] text-primary hover:underline"
            >
              PR #{result.number}
              <ExternalLink className="size-2.5" aria-hidden />
            </a>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function GitOperationErrorCard({ error }: { error: string }) {
  return (
    <div className="relative overflow-hidden rounded-sm border border-destructive/20 bg-destructive/[0.04]" role="alert">
      <div className="absolute inset-y-0 left-0 w-[3px] bg-destructive" />
      <div className="flex gap-2.5 py-3 pl-5 pr-4">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-destructive" aria-hidden />
        <p className="min-w-0 break-words text-xs leading-relaxed text-destructive">{error}</p>
      </div>
    </div>
  );
}

type GitOperationPanelProps = {
  currentBranch?: string;
  busy: boolean;
  operation?: GitOperation;
  progressAction: CommitDialogAction | null | undefined;
  result?: GitActionResponse;
  error?: string;
  retrying: boolean;
  onRetry: () => void;
  onDismiss: () => void;
};

function GitOperationPanelHeader({ title, branch, dismissible, onDismiss }: { title: string; branch?: string; dismissible: boolean; onDismiss: () => void }) {
  return (
    <div className="flex items-start gap-3 border-b border-border/70 px-4 py-3.5">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-background shadow-sm">
        <GitHubLogo className="size-4.5" aria-hidden />
      </div>
      <div className="min-w-0 flex-1 pt-0.5">
        <p className="truncate text-sm font-medium text-foreground">{title}</p>
        <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          {branch ? (
            <>
              <GitBranch className="size-3 shrink-0" aria-hidden />
              <span className="truncate font-mono">{branch}</span>
            </>
          ) : (
            "Repository activity"
          )}
        </p>
      </div>
      {dismissible ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Dismiss GitHub operation"
          onClick={onDismiss}
          className="-mr-1 -mt-1 size-7 shrink-0 text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5" aria-hidden />
        </Button>
      ) : null}
    </div>
  );
}

function GitOperationPanel({ currentBranch, busy, operation, progressAction, result, error, retrying, onRetry, onDismiss }: GitOperationPanelProps) {
  const title = progressTitleFor(operation, error, result, progressAction);
  const branch = operation?.branch ?? result?.branch ?? currentBranch;
  return (
    <aside
      aria-label="GitHub operation"
      className="git-operation-panel-in fixed right-3 top-15 z-50 w-[calc(100vw-1.5rem)] max-w-[380px] overflow-hidden rounded-lg border border-border/80 bg-popover text-popover-foreground shadow-2xl shadow-black/15 sm:right-4 sm:top-16"
    >
      <GitOperationPanelHeader title={title} branch={branch} dismissible={!busy && operation?.status !== "running"} onDismiss={onDismiss} />

      <div className="px-4 py-3.5">
        {operation ? (
          <ThreadGitOperationProgress
            operation={operation}
            retrying={retrying}
            onRetry={onRetry}
          />
        ) : busy && progressAction ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
            <Loader className="size-3.5 animate-spin" aria-hidden />
            {pendingLabels[progressAction]}
          </div>
        ) : null}

        {result && !operation ? <GitOperationResultCard result={result} /> : null}

        {error && !operation ? <GitOperationErrorCard error={error} /> : null}
      </div>
    </aside>
  );
}

export function ThreadCommitButton({
  projectId,
  threadId,
  disabled = false,
  gitStatusEnabled,
  thread,
}: ThreadCommitButtonProps & { thread?: ThreadCommitState | null }) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [progressOpen, setProgressOpen] = useState(true);
  const [dialogAction, setDialogAction] = useState<CommitDialogAction | null>(null);
  const [commitMessageDraft, setCommitMessageDraft] = useState("");
  const [activeOperationId, setActiveOperationId] = useState<string>();
  const [awaitingStatusFor, setAwaitingStatusFor] = useState<string>();
  const queryClient = useQueryClient();
  const gitStatusQuery = useThreadGitStatus({
    projectId,
    threadId,
    thread,
    enabled: gitStatusEnabled,
  });
  const status = gitStatusQuery.data ?? thread?.gitStatus;
  const resolution = useMemo(() => resolveThreadGitActions(status), [status]);
  const statusQueryKey = threadGitStatusQueryKey(projectId, threadId);
  const latestOperation = useQuery(api.threads.getLatestGitOperation, { threadId });
  const activeOperation = selectActiveOperation(latestOperation, activeOperationId);

  const mutation = useMutation<GitActionResponse, Error, GitActionVariables>({
    mutationKey: threadGitMutationKey(projectId, threadId),
    mutationFn: async ({ action, commitMessage, operationId }) => {
      return fetchJson<GitActionResponse>(
        threadApi(projectId, threadId),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, commitMessage, operationId }),
          errorMessage: "Could not complete the Git operation.",
        },
      );
    },
    onSuccess: () => {
      setCommitMessageDraft("");
    },
    onSettled: async () => {
      setAwaitingStatusFor(threadId);
      await queryClient.cancelQueries({ queryKey: statusQueryKey });
      await queryClient.invalidateQueries({ queryKey: statusQueryKey });
    },
  });

  const awaitingStatus = awaitingStatusFor === threadId;
  if (awaitingStatus && !mutation.isPending && !gitStatusQuery.isFetching) setAwaitingStatusFor(undefined);
  const working = mutation.isPending || awaitingStatus;
  const busy = working || activeOperation?.status === "running";
  const activeAction = busy ? mutation.variables?.action ?? dialogAction : dialogAction;
  const result = working ? undefined : mutation.data;
  const error = working ? undefined : mutation.error?.message;

  const runAction = (action: ThreadGitAction) => {
    const availability = resolution.actions[action];
    if (disabled || busy || !availability.enabled) return;

    mutation.reset();
    if (action === "view_pr") {
      const url = status?.pullRequest?.url;
      if (url) window.open(url, "_blank", "noopener,noreferrer");
      return;
    }

    setDialogAction(action);
    if (action === "commit" || action === "commit_push") {
      setDialogOpen(true);
    } else {
      const operationId = crypto.randomUUID();
      setActiveOperationId(operationId);
      setProgressOpen(true);
      mutation.mutate({ action, operationId });
    }
  };

  const submitCommit = () => {
    if (!dialogAction || (dialogAction !== "commit" && dialogAction !== "commit_push")) return;
    const commitMessage = commitMessageDraft.trim();
    mutation.reset();
    const operationId = crypto.randomUUID();
    setActiveOperationId(operationId);
    setDialogOpen(false);
    setProgressOpen(true);
    mutation.mutate({
      action: dialogAction,
      operationId,
      commitMessage: commitMessage || undefined,
    });
  };

  const retryOperation = () => {
    if (!activeOperation) return;
    mutation.reset();
    mutation.mutate({
      action: activeOperation.requestedAction,
      operationId: activeOperation.operationId,
      commitMessage: activeOperation.commitMessage,
    });
  };

  const primaryModel = primaryButtonModel(resolution, status, disabled, busy);
  const busyAction = working ? mutation.variables?.action : activeOperation?.requestedAction;
  const progressAction = activeOperation?.requestedAction ?? activeAction;
  const hasAction = busy || threadGitActions.some((action) => resolution.actions[action].enabled);
  const progressVisible = progressOpen && hasOperationActivity(activeOperation, busy, result, error);

  return (
    <>
      {hasAction ? (
        <ButtonGroup className="mr-1 h-9 self-center lg:h-8">
          <PrimaryGitActionButton
            model={primaryModel}
            busy={busy}
            busyAction={busyAction}
            onClick={() => resolution.primaryAction && runAction(resolution.primaryAction)}
          />
          <GitActionMenu resolution={resolution} disabled={disabled || busy} shipTone={primaryModel.shipTone} onRunAction={runAction} />
        </ButtonGroup>
      ) : null}

      <GitActionDialog
        open={dialogOpen}
        onOpenChange={(open) => !busy && setDialogOpen(open)}
        onCancel={() => setDialogOpen(false)}
        activeAction={activeAction}
        dialogAction={dialogAction}
        commitMessageDraft={commitMessageDraft}
        onCommitMessageChange={setCommitMessageDraft}
        onSubmitCommit={submitCommit}
      />

      {progressVisible ? (
        <GitOperationPanel
          currentBranch={status?.currentBranch}
          busy={busy}
          operation={activeOperation}
          progressAction={progressAction}
          result={result}
          error={error}
          retrying={working}
          onRetry={retryOperation}
          onDismiss={() => setProgressOpen(false)}
        />
      ) : null}
    </>
  );
}
