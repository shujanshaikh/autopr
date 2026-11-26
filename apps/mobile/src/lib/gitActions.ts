import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import {
  threadGitActionLabels,
  type ThreadGitAction,
  type ThreadGitActionResolution,
} from "@autopr/backend/convex/lib/threadGitActions";

export function createsPullRequest(action: ThreadGitAction) {
  return action === "create_pr"
    || action === "push_create_pr"
    || action === "commit_push_create_pr";
}

export type GitOverviewRow = "commit" | "push" | "pr" | "pull";

/**
 * The action a row runs. "Create PR" folds in the push the web does for an
 * unpushed branch, so one row covers both create_pr and push_create_pr.
 */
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

/**
 * The status fact a row carries when it is enabled. Facts live on the row they
 * belong to rather than crowding the header, matching the T3 Code sheet.
 */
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
    return `PR #${status.pullRequest.number} ${status.pullRequest.state}`;
  }
  return undefined;
}

/** One-line branch summary shown under the branch name. */
export function gitStatusSummary(status?: ThreadGitStatus | null) {
  if (!status) return "Checking status…";
  if (!status.isRepo) return "Not a Git repository";

  const parts: string[] = [
    status.hasWorkingTreeChanges ? fileCountLabel(status.changedFiles.length) : "Clean",
  ];
  if ((status.aheadCount ?? 0) > 0) parts.push(`${status.aheadCount} ahead`);
  if ((status.behindCount ?? 0) > 0) parts.push(`${status.behindCount} behind`);
  if (status.pullRequest?.state === "open") parts.push(`PR #${status.pullRequest.number} open`);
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
