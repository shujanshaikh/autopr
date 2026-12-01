import { Button } from "@autopr/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { Skeleton } from "@autopr/ui/components/skeleton";
import { cn } from "@autopr/ui/lib/utils";
import { formatRelativeTime } from "@autopr/shared/relative-time";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Copy,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Link2,
  MessageSquare,
  MoreHorizontal,
  RefreshCw,
  Tag,
  Users,
} from "lucide-react";
import { lazy, startTransition, Suspense, useEffect, useState } from "react";

import { MessageResponse } from "#/components/ai-elements/message";
import { GitHubLogo } from "#/components/icons/github-logo";
import type {
  GithubMergeMethod,
  GithubPullRequestActor,
  GithubPullRequestDetail,
  GithubPullRequestTimelineItem,
} from "#/lib/github-api";
import {
  prefetchProjectPullRequestFiles,
  useMergePullRequest,
  useProjectPullRequest,
  useProjectPullRequestTimeline,
} from "#/lib/project-pull-requests";
import { latestReviewerDecisions, pullRequestState, reviewDecisionLabel } from "#/lib/pull-request-review";
import { PullRequestChecks } from "./pull-request-checks";
import { PullRequestMergeButton } from "./pull-request-merge";
import { PullRequestProperty } from "./pull-request-property";
import { PullRequestStatus } from "./pull-request-status";

const loadCodeTab = () => import("./pull-request-code-tab");
const PullRequestCodeTab = lazy(() => loadCodeTab().then((module) => ({ default: module.PullRequestCodeTab })));

type DetailTab = "overview" | "activity" | "diff";

const TABS: Array<{ value: DetailTab; label: string }> = [
  { value: "overview", label: "Overview" },
  { value: "activity", label: "Activity" },
  { value: "diff", label: "Diff" },
];

const ICON_BUTTON = "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-[color:var(--project-panel-soft)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)] disabled:opacity-50";

const STATUS_LABEL = {
  open: "Ready for review",
  draft: "Draft",
  merged: "Merged",
  closed: "Closed",
};

function fullDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown date";
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function repositoryName(htmlUrl: string) {
  try {
    return new URL(htmlUrl).pathname.split("/")[2] ?? "";
  } catch {
    return "";
  }
}

function Avatar({ actor, className }: { actor: GithubPullRequestActor; className?: string }) {
  return actor.avatarUrl ? (
    <img src={actor.avatarUrl} alt="" className={cn("size-4 shrink-0 rounded-full bg-muted object-cover", className)} />
  ) : (
    <span className={cn("inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-[8px] text-muted-foreground", className)} aria-hidden="true">
      {actor.login.slice(0, 1).toUpperCase()}
    </span>
  );
}

function Actor({ actor }: { actor: GithubPullRequestActor }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={actor.login}>
      <Avatar actor={actor} />
      <span className="truncate">{actor.login}</span>
    </span>
  );
}

function DetailGhost() {
  return (
    <div className="flex h-full flex-col px-6 py-6">
      <Skeleton className="animate-none h-6 w-4/5 rounded-xs" />
      <Skeleton className="animate-none mt-2 h-6 w-3/5 rounded-xs" />
      <Skeleton className="animate-none mt-4 h-3 w-2/5 rounded-xs" />
      <div className="mt-8 space-y-3">
        {Array.from({ length: 4 }).map((_, index) => <Skeleton key={index} className="animate-none h-4 w-3/4 rounded-xs" />)}
      </div>
      <div className="mt-8 space-y-3">
        <Skeleton className="animate-none h-3 w-24 rounded-xs" />
        <Skeleton className="animate-none h-3 w-full rounded-xs" />
        <Skeleton className="animate-none h-3 w-11/12 rounded-xs" />
      </div>
    </div>
  );
}

function QueryFailure({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="m-5 rounded-lg border border-destructive/30 bg-destructive/[0.04] p-4" role="alert">
      <div className="flex items-center gap-2 text-sm font-medium text-destructive">
        <CircleAlert className="size-4" aria-hidden="true" />
        Could not load this pull request
      </div>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{message}</p>
      <Button type="button" variant="outline" size="sm" className="mt-3 h-7" onClick={onRetry}>
        <RefreshCw className="size-3.5" aria-hidden="true" />
        Try again
      </Button>
    </div>
  );
}

function Reviews({ detail, projectId }: { detail: GithubPullRequestDetail; projectId: string }) {
  const activity = useProjectPullRequestTimeline(projectId, detail.number);
  const decisions = latestReviewerDecisions(activity.data?.timeline ?? []);
  const requested = new Set(detail.requestedReviewers.map((actor) => actor.login.toLowerCase()));
  const reviewedLogins = new Set(decisions.map((review) => review.actor.login.toLowerCase()));
  const awaiting = detail.requestedReviewers.filter((actor) => !reviewedLogins.has(actor.login.toLowerCase()));

  return (
    <PullRequestProperty icon={Users} label="Reviews">
      {activity.isPending ? <span role="status" className="text-muted-foreground">Loading reviews…</span> : activity.error ? (
        <span role="alert" className="text-muted-foreground">Review history unavailable. <button type="button" onClick={() => void activity.refetch()} className="text-foreground underline underline-offset-4">Retry</button></span>
      ) : decisions.length === 0 && awaiting.length === 0 ? <span className="text-muted-foreground">No reviews yet</span> : null}
      {decisions.map((review) => (
        <a
          key={review.actor.login}
          href={review.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-w-0 items-center gap-1.5 hover:underline"
        >
          <Actor actor={review.actor} />
          <span className={cn("inline-flex items-center gap-1", review.state === "approved" ? "text-emerald-600 dark:text-emerald-400" : review.state === "changes_requested" ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground")}>
            {review.state === "approved" ? <Check className="size-3" aria-hidden="true" /> : null}
            {reviewDecisionLabel(review.state)}
          </span>
          {requested.has(review.actor.login.toLowerCase()) ? <span className="text-muted-foreground">· Review requested again</span> : null}
        </a>
      ))}
      {awaiting.map((actor) => (
        <span key={actor.login} className="inline-flex min-w-0 items-center gap-1.5">
          <Actor actor={actor} />
          <span className="text-muted-foreground">Awaiting review</span>
        </span>
      ))}
    </PullRequestProperty>
  );
}

function OverviewTab({ detail, projectId, onActivity, onDiff, onFixChecks, fixChecksDisabled }: {
  detail: GithubPullRequestDetail;
  projectId: string;
  onActivity: () => void;
  onDiff: () => void;
  onFixChecks?: (checkNames: string[]) => void;
  fixChecksDisabled?: boolean;
}) {
  const comments = detail.comments + detail.reviewComments;

  return (
    <div className="minimal-scrollbar h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl px-6 pb-10 pt-6">
        <h1 className="text-[22px] font-semibold leading-[1.3] tracking-[-0.015em] text-foreground [overflow-wrap:anywhere]">{detail.title}</h1>
        <div className="mt-3 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground" title={detail.author.login}>
            <Avatar actor={detail.author} className="size-5" />
            <span className="truncate">{detail.author.login}</span>
          </span>
          <span>{repositoryName(detail.htmlUrl)}#{detail.number}</span>
          <time dateTime={detail.createdAt} title={`Opened ${fullDate(detail.createdAt)}`}>{formatRelativeTime(new Date(detail.createdAt).getTime(), { suffix: true })}</time>
        </div>

        <div className="mt-7 space-y-1">
          <PullRequestProperty icon={GitBranch} label="Branch">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span className="truncate" title={detail.headRef}>{detail.headRef}</span>
              <ChevronRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate" title={detail.baseRef}>{detail.baseRef}</span>
            </span>
            <button type="button" onClick={onDiff} className="inline-flex items-center gap-1.5 rounded-md font-mono text-xs tabular-nums hover:underline" title={`${detail.changedFiles} files changed`}>
              <span className="text-[color:var(--cohere-deep-green)] dark:text-[color:var(--cohere-pale-green)]">+{detail.additions.toLocaleString()}</span>
              <span className="text-[color:var(--cohere-coral)]">−{detail.deletions.toLocaleString()}</span>
            </button>
          </PullRequestProperty>

          <StatusProperty detail={detail} />

          <PullRequestChecks
            projectId={projectId}
            number={detail.number}
            headSha={detail.headSha}
            htmlUrl={detail.htmlUrl}
            onFixChecks={detail.state === "open" ? onFixChecks : undefined}
            fixChecksDisabled={fixChecksDisabled}
          />

          <Reviews detail={detail} projectId={projectId} />

          <PullRequestProperty icon={MessageSquare} label="Activity">
            <button type="button" onClick={onActivity} className="text-left hover:underline">
              {comments} {comments === 1 ? "comment" : "comments"} · {detail.commits} {detail.commits === 1 ? "commit" : "commits"}
            </button>
          </PullRequestProperty>

          {detail.labels.length > 0 ? (
            <PullRequestProperty icon={Tag} label="Labels">
              {detail.labels.map((label) => (
                <span key={label.name} className="inline-flex h-5 items-center gap-1.5 rounded-full border border-border px-2 text-[11px] text-foreground">
                  <span className="size-1.5 rounded-full" style={{ backgroundColor: `#${label.color}` }} aria-hidden="true" />
                  {label.name}
                </span>
              ))}
            </PullRequestProperty>
          ) : null}
        </div>

        <DescriptionSection body={detail.body} />
      </div>
    </div>
  );
}

function StatusProperty({ detail }: { detail: GithubPullRequestDetail }) {
  const state = pullRequestState(detail);
  return (
    <PullRequestProperty icon={GitPullRequest} label="Status">
      <PullRequestStatus state={state} />
      <span>{STATUS_LABEL[state]}</span>
      {state === "merged" && detail.mergedAt ? <span className="text-muted-foreground" title={fullDate(detail.mergedAt)}>{formatRelativeTime(new Date(detail.mergedAt).getTime(), { suffix: true })}</span> : null}
      {detail.state === "open" ? <MergeabilityLabel detail={detail} /> : null}
    </PullRequestProperty>
  );
}

function MergeabilityLabel({ detail }: { detail: GithubPullRequestDetail }) {
  const hasConflicts = detail.mergeable === false || detail.mergeableState === "dirty";
  return (
    <span className={cn("inline-flex items-center gap-1", hasConflicts ? "text-destructive" : "text-muted-foreground")}>
      {hasConflicts ? <CircleAlert className="size-3.5" aria-hidden="true" /> : null}
      {hasConflicts ? `Conflicts with ${detail.baseRef}` : detail.mergeable === true ? "No conflicts" : "Checking mergeability…"}
    </span>
  );
}

function DescriptionSection({ body }: { body: string }) {
  const [descriptionOpen, setDescriptionOpen] = useState(true);
  return (
    <section className="mt-8">
      <button type="button" aria-expanded={descriptionOpen} onClick={() => setDescriptionOpen(!descriptionOpen)} className="inline-flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground">
        Description
        <ChevronDown className={cn("size-3.5 transition-transform", !descriptionOpen && "-rotate-90")} aria-hidden="true" />
      </button>
      {descriptionOpen ? (
        <div className="mt-3">
          {body.trim() ? <MessageResponse className="sd-render-soft !text-[14px] !leading-6 [&_p]:!text-[14px]">{body}</MessageResponse> : <p className="text-[13px] text-muted-foreground">No description provided.</p>}
        </div>
      ) : null}
    </section>
  );
}

function timelineLabel(item: GithubPullRequestTimelineItem) {
  if (item.kind === "commit") return "committed";
  if (item.kind === "comment") return "commented";
  if (item.kind === "review-comment") return "commented on code";
  if (item.state === "dismissed") return "had their review dismissed";
  if (item.state === "approved") return "approved these changes";
  if (item.state === "changes_requested") return "requested changes";
  return "reviewed";
}

function ActivityTab({ projectId, number }: { projectId: string; number: number }) {
  const query = useProjectPullRequestTimeline(projectId, number);
  if (query.isPending) return <DetailGhost />;
  if (query.error) return <QueryFailure message={query.error.message} onRetry={() => void query.refetch()} />;
  const items = query.data?.timeline ?? [];

  if (items.length === 0) {
    return <div className="grid h-full place-items-center p-8 text-center text-sm text-muted-foreground">No activity has been reported yet.</div>;
  }

  return (
    <div className="minimal-scrollbar h-full overflow-y-auto">
      <ol className="relative mx-auto ml-8 max-w-3xl border-l border-border py-6 pr-6">
        {items.map((item) => (
          <li key={item.id} className="relative pb-6 pl-6 last:pb-0">
            <span className="absolute -left-2.5 top-0 inline-flex size-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground">
              {item.kind === "commit" ? <GitCommitHorizontal className="size-3" aria-hidden="true" /> : <MessageSquare className="size-3" aria-hidden="true" />}
            </span>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[13px]">
              <span className="font-medium text-foreground"><Actor actor={item.actor} /></span>
              <span className="text-muted-foreground">{timelineLabel(item)}</span>
              <time className="ml-auto text-xs text-muted-foreground" dateTime={item.createdAt} title={fullDate(item.createdAt)}>{formatRelativeTime(new Date(item.createdAt).getTime(), { suffix: true })}</time>
            </div>
            {item.kind !== "commit" && item.path ? <a href={item.url} target="_blank" rel="noreferrer" className="mt-2 block truncate font-mono text-[11px] text-muted-foreground hover:text-foreground" title={item.path}>{item.path}{item.line ? `:${item.line}` : ""}</a> : null}
            {item.kind === "commit" ? (
              <a href={item.url} target="_blank" rel="noreferrer" className="mt-2 block rounded-lg border border-border bg-card px-3 py-2.5 hover:bg-[color:var(--project-panel-soft)]">
                <span className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{item.title}</span>
                  <code className="font-mono text-[10px] text-muted-foreground">{item.sha.slice(0, 7)}</code>
                </span>
                {item.message ? <span className="mt-1 block whitespace-pre-wrap text-xs text-muted-foreground">{item.message}</span> : null}
              </a>
            ) : item.body.trim() ? (
              <div className="mt-2 rounded-lg border border-border bg-card px-3 py-2.5">
                <MessageResponse className="sd-render-soft !text-[13px] !leading-6 [&_p]:!text-[13px]">{item.body}</MessageResponse>
              </div>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

function copyText(value: string) {
  void navigator.clipboard?.writeText(value).catch(() => undefined);
}

function DetailFailure({
  message,
  onBack,
  backOnlyOnMobile,
  onRetry,
}: {
  message: string;
  onBack?: () => void;
  backOnlyOnMobile: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      {onBack ? (
        <div className={cn("flex h-11 shrink-0 items-center px-3", backOnlyOnMobile && "md:hidden")}>
          <button type="button" onClick={onBack} aria-label="Back to pull requests" className={ICON_BUTTON}><ArrowLeft className="size-4" aria-hidden="true" /></button>
        </div>
      ) : null}
      <QueryFailure message={message} onRetry={onRetry} />
    </div>
  );
}

function MergeOrState({
  detail,
  pending,
  onMerge,
}: {
  detail: GithubPullRequestDetail;
  pending: boolean;
  onMerge: (method: GithubMergeMethod) => void;
}) {
  if (detail.state === "open") return <PullRequestMergeButton detail={detail} pending={pending} onMerge={onMerge} />;
  const state = pullRequestState(detail);
  return (
    <span className={cn("inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs", state === "merged" ? "text-violet-600 dark:text-violet-400" : "text-muted-foreground")}>
      <PullRequestStatus state={state} />
      {STATUS_LABEL[state]}
    </span>
  );
}

function MergeErrorBanner({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  return (
    <div role="alert" className="flex items-start gap-2 border-t border-destructive/25 bg-destructive/[0.05] px-3 py-2 text-xs text-destructive">
      <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">{message}</span>
      <button type="button" onClick={onDismiss} className="shrink-0 text-muted-foreground hover:text-foreground">Dismiss</button>
    </div>
  );
}

export function PullRequestDetail({
  projectId,
  number,
  onBack,
  backOnlyOnMobile = false,
  onOpenInAutoPR,
  onFixChecks,
  fixChecksDisabled,
}: {
  projectId: string;
  number: number;
  onBack?: () => void;
  backOnlyOnMobile?: boolean;
  onOpenInAutoPR: () => void;
  onFixChecks?: (checkNames: string[]) => void;
  fixChecksDisabled?: boolean;
}) {
  const [tab, setTab] = useState<DetailTab>("overview");
  const showTab = (next: DetailTab) => startTransition(() => setTab(next));
  const queryClient = useQueryClient();
  const query = useProjectPullRequest(projectId, number);
  const merge = useMergePullRequest(projectId, number);
  const fetches = useIsFetching({ queryKey: ["project", projectId, "pull", number], predicate: (query) => query.getObserversCount() > 0 });
  const detail = query.data?.pullRequest;
  const headSha = detail?.headSha;

  useEffect(() => {
    if (!headSha) return;
    prefetchProjectPullRequestFiles(queryClient, projectId, number, headSha);
    loadCodeTab().catch(() => undefined);
  }, [headSha, number, projectId, queryClient]);

  if (query.isPending) return <DetailGhost />;
  if (query.error || !detail) {
    return (
      <DetailFailure
        message={query.error?.message ?? "The pull request was unavailable."}
        onBack={onBack}
        backOnlyOnMobile={backOnlyOnMobile}
        onRetry={() => void query.refetch()}
      />
    );
  }

  const reference = `${repositoryName(detail.htmlUrl)}#${detail.number}`;
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["project", projectId, "pull", number] });

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <header className="@container shrink-0 border-b border-border">
        <div className="flex h-11 items-center gap-2 px-3">
          {onBack ? <button type="button" onClick={onBack} aria-label="Back to pull requests" className={cn(ICON_BUTTON, backOnlyOnMobile && "md:hidden")}><ArrowLeft className="size-4" aria-hidden="true" /></button> : null}
          <h2 className="min-w-0 truncate text-sm font-medium text-foreground" title={reference}>{reference}</h2>
          <span className="ml-auto truncate text-[11px] text-muted-foreground" title={`Updated ${fullDate(detail.updatedAt)}`}>Updated {formatRelativeTime(new Date(detail.updatedAt).getTime(), { suffix: true })}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 px-3 pb-2.5">
          <nav className="flex shrink-0 items-center gap-1" aria-label="Pull request views">
            {TABS.map((item) => (
              <button
                key={item.value}
                type="button"
                aria-current={tab === item.value ? "page" : undefined}
                onClick={() => showTab(item.value)}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors",
                  tab === item.value ? "border-border bg-[color:var(--project-panel-soft)] text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {item.label}
                {item.value === "diff" ? <span className="font-mono text-[10px] tabular-nums text-muted-foreground">{detail.changedFiles}</span> : null}
              </button>
            ))}
          </nav>
          <span className="flex-1" />
          <button type="button" onClick={refresh} disabled={fetches > 0} aria-label="Refresh pull request" title="Refresh" className={ICON_BUTTON}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
          </button>
          <a href={detail.htmlUrl} target="_blank" rel="noreferrer" aria-label="Open in GitHub" title="Open in GitHub" className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-2 text-xs text-foreground transition-colors hover:bg-[color:var(--project-panel-soft)] @[36rem]:px-2.5">
            <GitHubLogo className="size-3.5" aria-hidden="true" />
            <span className="hidden @[36rem]:inline">Open in GitHub</span>
          </a>
          <MergeOrState detail={detail} pending={merge.isPending} onMerge={(method) => merge.mutate({ method, headSha: detail.headSha })} />
          <DropdownMenu>
            <DropdownMenuTrigger render={<button type="button" aria-label="More pull request actions" className={ICON_BUTTON} />}>
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52 rounded-lg p-1 shadow-lg">
              <DropdownMenuItem className="gap-2.5 rounded-md px-2 py-1.5 text-[13px]" disabled={detail.state !== "open"} onClick={onOpenInAutoPR}>
                <ArrowUpRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
                Open in AutoPR
              </DropdownMenuItem>
              <DropdownMenuSeparator className="mx-0 my-1" />
              <DropdownMenuItem className="gap-2.5 rounded-md px-2 py-1.5 text-[13px]" onClick={() => copyText(detail.headRef)}>
                <Copy className="size-3.5 text-muted-foreground" aria-hidden="true" />
                Copy branch name
              </DropdownMenuItem>
              <DropdownMenuItem className="gap-2.5 rounded-md px-2 py-1.5 text-[13px]" onClick={() => copyText(detail.htmlUrl)}>
                <Link2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
                Copy link
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {merge.error ? <MergeErrorBanner message={merge.error.message} onDismiss={() => merge.reset()} /> : null}
      </header>

      <div className="min-h-0 flex-1">
        <Suspense fallback={<DetailGhost />}>
          {tab === "overview" ? (
            <OverviewTab
              detail={detail}
              projectId={projectId}
              onActivity={() => showTab("activity")}
              onDiff={() => showTab("diff")}
              onFixChecks={onFixChecks}
              fixChecksDisabled={fixChecksDisabled}
            />
          ) : null}
          {tab === "activity" ? <ActivityTab projectId={projectId} number={number} /> : null}
          {tab === "diff" ? <PullRequestCodeTab key={detail.headSha} projectId={projectId} number={number} headSha={detail.headSha} /> : null}
        </Suspense>
      </div>
    </div>
  );
}
