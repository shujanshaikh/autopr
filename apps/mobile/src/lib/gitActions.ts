import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import {
  threadGitActionLabels,
  type ThreadGitAction,
  type ThreadGitActionResolution,
} from "@autopr/backend/convex/lib/threadGitActions";

export type GitOverviewRow = "commit" | "push" | "pr" | "pull";

export function rowAction(
  row: GitOverviewRow,
  resolution: ThreadGitActionResolution,
): ThreadGitAction {
  if (row === "commit") return "commit";
  if (row === "push") return "push";
  if (row === "pull") return "pull";
  if (resolution.actions.view_pr.enabled) return "view_pr";
  return resolution.actions.create_pr.enabled ? "create_pr" : "push_create_pr";
}

export function rowLabel(row: GitOverviewRow, resolution: ThreadGitActionResolution) {
  const action = rowAction(row, resolution);
  if (row === "pr") return action === "view_pr" ? "View PR" : "Create PR";
  return threadGitActionLabels[action];
}

function fileCountLabel(count: number) {
  return `${count} file${count === 1 ? "" : "s"} changed`;
}

function commitCountLabel(count: number, direction: "ahead" | "behind") {
  return `${count} commit${count === 1 ? "" : "s"} ${direction}`;
}

export function rowDetail(row: GitOverviewRow, status?: ThreadGitStatus | null) {
  if (!status) return undefined;
  if (row === "commit" && status.hasWorkingTreeChanges) {
    return fileCountLabel(status.changedFiles.length);
  }
  if (row === "push" && (status.aheadCount ?? 0) > 0) {
    return commitCountLabel(status.aheadCount ?? 0, "ahead");
  }
  if (row === "pull" && (status.behindCount ?? 0) > 0) {
    return commitCountLabel(status.behindCount ?? 0, "behind");
  }
  if (row === "pr" && status.pullRequest) {
    const failed = status.pullRequest.checks?.failed ?? 0;
    const suffix = failed > 0 ? ` · ${failed} failed` : "";
    return `PR #${status.pullRequest.number} ${status.pullRequest.state}${suffix}`;
  }
  return undefined;
}

export function gitStatusSummary(status?: ThreadGitStatus | null) {
  if (!status) return "Checking status…";
  if (!status.isRepo) return "Not a Git repository";

  const parts: string[] = [
    status.hasWorkingTreeChanges ? fileCountLabel(status.changedFiles.length) : "Clean",
  ];
  if ((status.aheadCount ?? 0) > 0) parts.push(`${status.aheadCount} ahead`);
  if ((status.behindCount ?? 0) > 0) parts.push(`${status.behindCount} behind`);
  if (status.pullRequest?.state === "open") {
    const failed = status.pullRequest.checks?.failed ?? 0;
    parts.push(failed > 0 ? `PR #${status.pullRequest.number} · ${failed} CI failed` : `PR #${status.pullRequest.number} open`);
  }
  return parts.join(" · ");
}

export function changedFileTotals(status?: ThreadGitStatus | null) {
  return (status?.changedFiles ?? []).reduce(
    (totals, file) => ({
      additions: totals.additions + (file.additions ?? 0),
      deletions: totals.deletions + (file.deletions ?? 0),
    }),
    { additions: 0, deletions: 0 },
  );
}
