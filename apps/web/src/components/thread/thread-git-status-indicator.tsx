import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import { cn } from "@autopr/ui/lib/utils";
import { GitBranch, Loader2, RefreshCw } from "lucide-react";

import { useProjectPullRequestChecks } from "#/lib/project-pull-requests";
import type { GithubPullRequestChecks } from "#/lib/github-api";
import { summarizePullRequestChecks } from "#/lib/pull-request-ci";
import { resolveThreadBranchLabel, useThreadGitStatus } from "#/lib/thread-git-status-query";

interface ThreadGitStatusIndicatorProps {
  projectId: string;
  threadId: string;
  thread: { gitStatus?: ThreadGitStatus; gitStatusInvalidatedAt?: number };
  expectedBranch?: string;
  enabled: boolean;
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

type StatusTone = "quiet" | "info" | "attention" | "danger";

const kindTones: Record<ThreadGitStatus["kind"], StatusTone> = {
  not_repository: "quiet",
  synchronized: "quiet",
  no_remote: "quiet",
  uncommitted: "attention",
  ahead: "attention",
  no_upstream: "attention",
  behind: "info",
  diverged: "danger",
  detached: "danger",
  remote_unavailable: "danger",
};

const toneText: Record<StatusTone, string> = {
  quiet: "text-muted-foreground",
  info: "text-[color:var(--framer-accent-blue)]",
  attention: "text-[color:var(--framer-gradient-orange)]",
  danger: "text-[color:var(--framer-gradient-coral)]",
};

const shellClassName =
  "hidden h-8 min-w-0 max-w-full items-center gap-2 rounded-[8px] border border-transparent px-2.5 font-mono text-[11px] lg:inline-flex";

function statusDescription(status: ThreadGitStatus) {
  const pieces = [kindLabels[status.kind]];
  if (status.hasWorkingTreeChanges) {
    pieces.push(`${status.changedFiles.length}${status.changedFilesTruncated ? "+" : ""} changed ${status.changedFiles.length === 1 ? "file" : "files"}`);
  }
  if (status.aheadCount !== null) pieces.push(`${status.aheadCount} ahead`);
  if (status.behindCount !== null) pieces.push(`${status.behindCount} behind`);
  if (status.pullRequest?.checks) {
    const { failed, pending, passed } = status.pullRequest.checks;
    if (failed > 0) pieces.push(`${failed} CI ${failed === 1 ? "check" : "checks"} failed`);
    else if (pending > 0) pieces.push(`${pending} CI ${pending === 1 ? "check" : "checks"} pending`);
    else if (passed > 0) pieces.push("CI checks passed");
  }
  if (status.remoteError?.message) pieces.push(status.remoteError.message);
  return pieces.join(" · ");
}

function Divider() {
  return <span className="h-3 w-px shrink-0 bg-[color:var(--project-line)]" aria-hidden />;
}

function withLiveChecks(rawStatus: ThreadGitStatus | undefined, checks: GithubPullRequestChecks | undefined) {
  return rawStatus?.pullRequest && checks
    ? {
        ...rawStatus,
        pullRequest: {
          ...rawStatus.pullRequest,
          checks: summarizePullRequestChecks(checks),
        },
      }
    : rawStatus;
}

function GitStatusPlaceholder({ fetching, errorMessage }: { fetching: boolean; errorMessage?: string }) {
  return (
    <div className={cn(shellClassName, "text-muted-foreground")}>
      {fetching ? <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden /> : <GitBranch className="size-3.5 shrink-0 opacity-70" aria-hidden />}
      <span className="truncate">{errorMessage ?? "Reading Git status…"}</span>
    </div>
  );
}

function GitStatusCounts({ status }: { status: ThreadGitStatus }) {
  const aheadCount = status.aheadCount ?? 0;
  const behindCount = status.behindCount ?? 0;
  const hasCounts = aheadCount > 0 || behindCount > 0 || status.hasWorkingTreeChanges;
  if (!hasCounts) return null;
  return (
    <>
      <Divider />
      <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
        {aheadCount > 0 ? (
          <span className="text-[color:var(--framer-accent-blue)]">↑{aheadCount}</span>
        ) : null}
        {behindCount > 0 ? (
          <span className="text-[color:var(--framer-accent-blue)]">↓{behindCount}</span>
        ) : null}
        {status.hasWorkingTreeChanges ? (
          <span className="text-[color:var(--framer-gradient-orange)]">
            ~{status.changedFiles.length}{status.changedFilesTruncated ? "+" : ""}
          </span>
        ) : null}
      </span>
    </>
  );
}

function GitStatusPullRequestChecks({ checks }: { checks: NonNullable<ThreadGitStatus["pullRequest"]>["checks"] }) {
  if (checks && checks.failed > 0) {
    return (
      <span className="shrink-0 whitespace-nowrap tabular-nums text-[color:var(--framer-gradient-coral)]">
        {checks.failed} failed
      </span>
    );
  }
  if (checks && checks.pending > 0) {
    return (
      <span className="shrink-0 whitespace-nowrap tabular-nums text-[color:var(--framer-gradient-orange)]">
        {checks.pending} pending
      </span>
    );
  }
  return null;
}

function GitStatusPullRequest({ pullRequest }: { pullRequest: ThreadGitStatus["pullRequest"] }) {
  if (!pullRequest) return null;
  return (
    <>
      <Divider />
      <span className="shrink-0 whitespace-nowrap tabular-nums text-[color:var(--framer-accent-blue)]">
        PR #{pullRequest.number}
      </span>
      <GitStatusPullRequestChecks checks={pullRequest.checks} />
    </>
  );
}

export function ThreadGitStatusIndicator({
  projectId,
  threadId,
  thread,
  expectedBranch,
  enabled,
}: ThreadGitStatusIndicatorProps) {
  const query = useThreadGitStatus({ projectId, threadId, thread, enabled });
  const rawStatus = query.data ?? thread.gitStatus;
  const openPullRequest = rawStatus?.pullRequest?.state === "open" ? rawStatus.pullRequest : undefined;
  const checksQuery = useProjectPullRequestChecks(
    projectId,
    openPullRequest?.number,
    openPullRequest?.headSha,
    enabled && Boolean(openPullRequest?.headSha),
  );
  const status = withLiveChecks(rawStatus, checksQuery.data);

  if (!status) {
    return <GitStatusPlaceholder fetching={query.isFetching} errorMessage={query.error?.message} />;
  }

  const description = statusDescription(status);
  const tone = kindTones[status.kind];
  const branch = resolveThreadBranchLabel({
    status,
    expectedBranch,
    invalidatedAt: thread.gitStatusInvalidatedAt,
    readFailed: query.isError,
  }) ?? "unknown branch";

  return (
    <button
      type="button"
      onClick={() => void query.refetch()}
      disabled={query.isFetching}
      className={cn(
        shellClassName,
        "group text-muted-foreground transition-colors duration-200 ease-out",
        "hover:border-[color:var(--project-line)] hover:bg-[color:var(--project-panel-soft)] hover:text-foreground",
        "focus-visible:outline-none focus-visible:border-[color:var(--project-line)] focus-visible:bg-[color:var(--project-panel-soft)] focus-visible:ring-[1.5px] focus-visible:ring-[color:var(--cohere-form-focus)]",
        "disabled:cursor-wait",
      )}
      aria-label={`${description}. Refresh Git status.`}
      title={description}
    >
      <GitBranch
        className={cn("size-3.5 shrink-0 transition-colors", toneText[tone])}
        aria-hidden
      />
      <span className="min-w-0 truncate font-medium text-foreground/85">{branch}</span>

      <GitStatusCounts status={status} />

      <GitStatusPullRequest pullRequest={status.pullRequest} />

      <span className="hidden shrink-0 items-center gap-2 xl:flex">
        <Divider />
        <span className="whitespace-nowrap text-muted-foreground">{kindLabels[status.kind]}</span>
      </span>

      <span className="ml-0.5 flex size-3.5 shrink-0 items-center justify-center" aria-hidden>
        {query.isFetching ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <RefreshCw className="size-3.5 opacity-0 transition-opacity duration-200 ease-out group-hover:opacity-70 group-focus-visible:opacity-70" />
        )}
      </span>
    </button>
  );
}
