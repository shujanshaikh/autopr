import { autopilotStatus, type AutopilotState } from "@autopr/backend/convex/lib/autopilot";
import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { threadApi } from "@autopr/shared/web-api";
import { Check, ExternalLink, Eye, GitCompareArrows, MoreHorizontal, RefreshCw } from "lucide-react";
import { useState } from "react";

import { MoveToCloudDialog, ThreadDeviceItems } from "#/components/devices/thread-device";
import { fetchJson } from "#/lib/fetch-json";
import { resolveThreadBranchLabel, useThreadGitStatus } from "#/lib/thread-git-status-query";

export const CHANGES_PANEL_SHORTCUT = "⇧⌘G";

export function isChangesPanelShortcut(event: KeyboardEvent) {
  return (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "g";
}

const kindLabels: Record<ThreadGitStatus["kind"], string> = {
  not_repository: "Not a Git repository",
  synchronized: "Clean and synchronized",
  uncommitted: "Uncommitted changes",
  ahead: "Ahead of upstream",
  behind: "Behind upstream",
  diverged: "Diverged from upstream",
  detached: "Detached HEAD",
  no_upstream: "No upstream",
  no_remote: "No remote",
  remote_unavailable: "Remote unavailable",
};

function statusDescription(status: ThreadGitStatus) {
  const pieces = [kindLabels[status.kind]];
  if (status.aheadCount) pieces.push(`${status.aheadCount} ahead`);
  if (status.behindCount) pieces.push(`${status.behindCount} behind`);
  if (status.remoteError?.message) pieces.push(status.remoteError.message);
  return pieces.join(" · ");
}

function changeSummary(status: ThreadGitStatus | undefined) {
  if (!status?.hasWorkingTreeChanges) return null;
  const files = status.changedFiles;
  if (status.changedFilesTruncated || files.some((file) => file.additions === undefined && file.deletions === undefined)) {
    return { files: `${files.length}${status.changedFilesTruncated ? "+" : ""}` };
  }
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions ?? 0;
    deletions += file.deletions ?? 0;
  }
  return { additions, deletions };
}

function AutopilotMenuItem({ projectId, threadId, autopilot }: { projectId: string; threadId: string; autopilot?: AutopilotState }) {
  const enabled = Boolean(autopilot?.enabled);
  return (
    <DropdownMenuItem
      onClick={() => void fetchJson(threadApi(projectId, threadId), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "set_autopilot", enabled: !enabled }),
        errorMessage: "Could not change autopilot.",
      }).catch(() => undefined)}
      className="gap-2.5 px-2.5"
    >
      <Eye className="size-4 text-muted-foreground" aria-hidden="true" />
      <span className="flex-1">{enabled ? "Turn off autopilot" : "Turn on autopilot"}</span>
      {enabled ? <span className="text-[11px] text-muted-foreground">{autopilotStatus(autopilot)?.label}</span> : null}
    </DropdownMenuItem>
  );
}

export function ThreadHeaderMenu({
  projectId,
  threadId,
  thread,
  activeRunId,
  title,
  expectedBranch,
  gitStatusEnabled,
  changesOpen,
  onChangesOpenChange,
}: {
  projectId: string;
  threadId: string;
  thread: { gitStatus?: ThreadGitStatus; gitStatusInvalidatedAt?: number; autopilot?: AutopilotState; pullRequest?: object; deviceId?: string };
  activeRunId: string | undefined;
  title: string;
  expectedBranch?: string;
  gitStatusEnabled: boolean;
  changesOpen: boolean;
  onChangesOpenChange: (open: boolean) => void;
}) {
  const [movingToCloud, setMovingToCloud] = useState(false);
  const query = useThreadGitStatus({ projectId, threadId, thread, enabled: gitStatusEnabled });
  const status = query.data ?? thread.gitStatus;
  const branch = resolveThreadBranchLabel({
    status,
    expectedBranch,
    invalidatedAt: thread.gitStatusInvalidatedAt,
    readFailed: query.isError,
  });
  const changes = changeSummary(status);
  const pullRequest = status?.pullRequest;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              aria-label="Thread menu"
              className="mr-1.5 inline-flex size-9 shrink-0 items-center justify-center rounded-[10px] text-muted-foreground outline-none transition-colors hover:bg-[color:var(--project-panel-soft)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 data-[popup-open]:bg-[color:var(--project-panel-soft)] data-[popup-open]:text-foreground lg:mr-0 lg:size-8 lg:rounded-[8px]"
            />
          }
        >
          <MoreHorizontal className="size-4" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={6} className="w-72 rounded-[var(--radius-lg)] p-1">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="px-2.5 pb-1.5 pt-2">
              <span className="block truncate text-[13px] font-medium text-foreground">{title}</span>
              {branch ? <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">{branch}</span> : null}
              {status || query.error ? (
                <span className="mt-0.5 block text-[11px] text-muted-foreground">
                  {status ? statusDescription(status) : query.error?.message}
                </span>
              ) : null}
            </DropdownMenuLabel>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => onChangesOpenChange(!changesOpen)} className="gap-2.5 px-2.5">
            <GitCompareArrows className="size-4 text-muted-foreground" aria-hidden="true" />
            <span className="flex-1">Changes</span>
            {changes && "files" in changes ? (
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">~{changes.files}</span>
            ) : changes ? (
              <span className="font-mono text-[11px] tabular-nums">
                <span className="text-[color:var(--framer-success)]">+{changes.additions}</span>{" "}
                <span className="text-[color:var(--framer-gradient-coral)]">−{changes.deletions}</span>
              </span>
            ) : null}
            {changesOpen ? (
              <Check className="size-3.5 text-foreground" aria-label="Open" />
            ) : (
              <kbd className="hidden font-sans text-[11px] tracking-wider text-muted-foreground lg:inline">{CHANGES_PANEL_SHORTCUT}</kbd>
            )}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!gitStatusEnabled || query.isFetching}
            onClick={() => void query.refetch()}
            className="gap-2.5 px-2.5"
          >
            <RefreshCw className="size-4 text-muted-foreground" aria-hidden="true" />
            <span className="flex-1">Refresh Git status</span>
          </DropdownMenuItem>
          {!thread.pullRequest ? null : (
            <AutopilotMenuItem projectId={projectId} threadId={threadId} autopilot={thread.autopilot} />
          )}
          {thread.deviceId ? <ThreadDeviceItems deviceId={thread.deviceId} onMoveToCloud={() => setMovingToCloud(true)} /> : null}
          {pullRequest ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => window.open(pullRequest.url, "_blank", "noopener,noreferrer")}
                className="gap-2.5 px-2.5"
              >
                <ExternalLink className="size-4 text-muted-foreground" aria-hidden="true" />
                <span className="flex-1">Open pull request</span>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">#{pullRequest.number}</span>
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {thread.deviceId || movingToCloud ? (
        <MoveToCloudDialog projectId={projectId} threadId={threadId} activeRunId={activeRunId} open={movingToCloud} onOpenChange={setMovingToCloud} />
      ) : null}
    </>
  );
}
