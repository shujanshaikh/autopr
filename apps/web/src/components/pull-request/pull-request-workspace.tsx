import { Skeleton } from "@autopr/ui/components/skeleton";
import { cn } from "@autopr/ui/lib/utils";
import { formatRelativeTime } from "@autopr/shared/relative-time";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, ChevronDown, GitPullRequest, Plus, Refresh, Search, X } from "@autopr/ui/components/icons";
import { useMemo, useState, type ReactNode } from "react";

import { OpenGithubPullRequestDialog } from "#/components/github/open-pull-request-dialog";
import { GitHubLogo } from "#/components/icons/github-logo";
import { MobileSidebarTrigger } from "#/components/mobile-sidebar-trigger";
import type { GithubPullRequestListItem } from "#/lib/github-api";
import { useProjectOpenPullRequests, useProjectPullRequests } from "#/lib/project-pull-requests";
import { isOpenFilter, pullRequestList, type PullRequestFilter, type PullRequestList } from "#/lib/pull-request-list";
import { pullRequestState } from "#/lib/pull-request-review";
import { PullRequestDetail } from "./pull-request-detail";
import { PullRequestStatus } from "./pull-request-status";

const FILTERS: Array<{ value: PullRequestFilter; label: string }> = [
  { value: "open", label: "Open" },
  { value: "draft", label: "Draft" },
  { value: "merged", label: "Merged" },
  { value: "closed", label: "Closed" },
  { value: "all", label: "All" },
];

const ICON_BUTTON = "inline-flex size-9 shrink-0 items-center justify-center rounded-[10px] md:size-7 md:rounded-md text-muted-foreground transition-colors hover:bg-[color:var(--project-panel-soft)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)] disabled:opacity-50";

function PullAvatar({ pull }: { pull: GithubPullRequestListItem }) {
  return pull.userAvatarUrl ? (
    <img src={pull.userAvatarUrl} alt="" title={pull.user} className="size-[18px] shrink-0 rounded-full bg-muted object-cover" />
  ) : (
    <span title={pull.user} className="inline-flex size-[18px] shrink-0 items-center justify-center rounded-full bg-muted text-[9px] font-medium text-muted-foreground" aria-hidden="true">
      {pull.user.slice(0, 1).toUpperCase()}
    </span>
  );
}

function PullRow({ pull, selected, onSelect }: { pull: GithubPullRequestListItem; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      onClick={onSelect}
      title={`${pull.title}\n${pull.user} · ${pull.headRef} → ${pull.baseRef}`}
      className={cn(
        "grid h-11 w-full grid-cols-[auto_auto_auto_minmax(0,1fr)_auto] items-center gap-2.5 rounded-md px-3 text-left transition-colors",
        selected ? "bg-[color:var(--project-selected)]" : "hover:bg-[color:color-mix(in_srgb,var(--project-panel-soft)_70%,transparent)]",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[color:var(--cohere-form-focus)]",
      )}
    >
      <PullRequestStatus state={pullRequestState(pull)} />
      <span className="min-w-[3ch] text-[13px] tabular-nums text-muted-foreground">#{pull.number}</span>
      <PullAvatar pull={pull} />
      <span className="truncate text-[13px] text-foreground">{pull.title}</span>
      <span className="pl-2 text-xs tabular-nums text-muted-foreground">{formatRelativeTime(new Date(pull.updatedAt).getTime())}</span>
    </button>
  );
}

function ListGhost({ className }: { className?: string }) {
  return (
    <div className={className}>
      {Array.from({ length: 9 }).map((_, index) => (
        <div key={index} className="flex h-11 items-center gap-3 px-3">
          <Skeleton className="animate-none size-3.5 rounded-xs" />
          <Skeleton className="animate-none h-3 w-8 rounded-xs" />
          <Skeleton className="animate-none size-[18px] rounded-full" />
          <Skeleton className="animate-none h-3 flex-1 rounded-xs" />
          <Skeleton className="animate-none h-3 w-6 rounded-xs" />
        </div>
      ))}
    </div>
  );
}

function EmptyList({ filtered }: { filtered: boolean }) {
  return (
    <div className="flex min-h-48 flex-col items-center justify-center px-8 text-center">
      <p className="text-sm text-muted-foreground">{filtered ? "No matching pull requests" : "No pull requests yet"}</p>
      {filtered ? <p className="mt-1 max-w-64 text-xs leading-relaxed text-muted-foreground/70">Try a different state or search term.</p> : null}
    </div>
  );
}

function ListError({ error, onRetry }: { error: Error; onRetry: () => void }) {
  return (
    <div className="m-4 text-xs" role="alert"><p className="font-medium text-destructive">Could not load pull requests</p><p className="mt-1 text-muted-foreground">{error.message}</p><button type="button" onClick={onRetry} className="mt-2 text-foreground underline underline-offset-4">Retry</button></div>
  );
}

const COUNT_FORMAT = new Intl.NumberFormat("en", { notation: "compact" });

function PullCount({ count, paged, partial }: { count: number; paged: boolean; partial: boolean }) {
  return <span className={cn("tabular-nums text-muted-foreground/80", paged && "min-w-[4ch] text-left")}>{COUNT_FORMAT.format(count)}{paged && partial ? "+" : null}</span>;
}

function PullList({
  list,
  error,
  repoFullName,
  selectedNumber,
  filter,
  query,
  searchOpen,
  onFilter,
  onQuery,
  onCloseSearch,
  onSelect,
  onRetry,
}: {
  list: PullRequestList;
  error: Error | null;
  repoFullName?: string;
  selectedNumber?: number;
  filter: PullRequestFilter;
  query: string;
  searchOpen: boolean;
  onFilter: (filter: PullRequestFilter) => void;
  onQuery: (query: string) => void;
  onCloseSearch: () => void;
  onSelect: (pull: GithubPullRequestListItem) => void;
  onRetry: () => void;
}) {
  const [groupOpen, setGroupOpen] = useState(true);
  const { counts, countsPartial, openPaged } = list;
  const visible = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return list.rows(filter).filter((pull) => {
      if (!normalizedQuery) return true;
      return [pull.title, pull.user, pull.headRef, pull.baseRef, String(pull.number)].some((value) => value.toLowerCase().includes(normalizedQuery));
    });
  }, [filter, list, query]);

  const loading = visible.length === 0 && !list.settled(filter);
  const rows = () => {
    if (loading) return error ? <ListError error={error} onRetry={onRetry} /> : <ListGhost />;
    if (visible.length === 0) return <EmptyList filtered={counts.all > 0} />;
    return visible.map((pull) => <PullRow key={pull.id} pull={pull} selected={pull.number === selectedNumber} onSelect={() => onSelect(pull)} />);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 space-y-2 px-3 pb-2 pt-2.5">
        {searchOpen ? (
          <div className="flex h-8 items-center gap-2 rounded-md border border-border bg-background px-2.5 focus-within:border-[color:var(--cohere-form-focus)]">
            <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <input
              autoFocus
              value={query}
              onChange={(event) => onQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Escape") onCloseSearch(); }}
              placeholder="Search by title, author, branch, or number"
              aria-label="Search pull requests"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground/60"
            />
            <button type="button" onClick={onCloseSearch} aria-label="Close search" className="text-muted-foreground hover:text-foreground"><X className="size-3.5" aria-hidden="true" /></button>
          </div>
        ) : null}
        <div className="flex items-center gap-1.5 overflow-x-auto" role="group" aria-label="Filter pull requests">
          {FILTERS.map((item) => (
            <button
              key={item.value}
              type="button"
              aria-pressed={filter === item.value}
              onClick={() => onFilter(item.value)}
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors",
                filter === item.value ? "border-border bg-[color:var(--project-panel-soft)] text-foreground" : "border-border/60 text-muted-foreground hover:text-foreground",
              )}
            >
              {item.label}
              <PullCount count={counts[item.value]} paged={openPaged && isOpenFilter(item.value)} partial={countsPartial} />
            </button>
          ))}
        </div>
      </div>
      <div className="minimal-scrollbar min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        <button
          type="button"
          aria-expanded={groupOpen}
          onClick={() => setGroupOpen(!groupOpen)}
          className="mt-1 flex h-9 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-foreground hover:bg-[color:color-mix(in_srgb,var(--project-panel-soft)_70%,transparent)]"
        >
          <ChevronDown className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", !groupOpen && "-rotate-90")} aria-hidden="true" />
          <span className="truncate">{repoFullName ?? "Repository"}</span>
          <span className="tabular-nums text-muted-foreground">{loading ? null : visible.length}</span>
        </button>
        {groupOpen ? rows() : null}
      </div>
    </div>
  );
}

function ListState({
  isPending,
  error,
  onRetry,
  children,
}: {
  isPending: boolean;
  error: Error | null;
  onRetry: () => void;
  children: ReactNode;
}) {
  if (isPending) return <div className="min-h-0 flex-1 overflow-hidden"><ListGhost className="space-y-1 p-2" /></div>;
  if (error) return <ListError error={error} onRetry={onRetry} />;
  return children;
}

function ListHeader({
  page,
  refreshing,
  searchOpen,
  githubUrl,
  onToggleSearch,
  onRefresh,
  onOpenReference,
}: {
  page: boolean;
  refreshing: boolean;
  searchOpen: boolean;
  githubUrl?: string;
  onToggleSearch: () => void;
  onRefresh: () => void;
  onOpenReference: () => void;
}) {
  return (
    <header className="flex h-14 shrink-0 items-center gap-1 border-b border-border pl-1.5 pr-2 md:h-11 md:px-3">
      {page ? <MobileSidebarTrigger className="mr-1" /> : null}
      <h1 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">Pull requests</h1>
      {refreshing ? <span role="status" className="mr-1 text-[11px] text-muted-foreground">Refreshing…</span> : null}
      <button type="button" onClick={onToggleSearch} aria-pressed={searchOpen} aria-label="Search pull requests" title="Search" className={cn(ICON_BUTTON, searchOpen && "bg-[color:var(--project-panel-soft)] text-foreground")}>
        <Search className="size-4" aria-hidden="true" />
      </button>
      <button type="button" onClick={onRefresh} disabled={refreshing} className={ICON_BUTTON} aria-label="Refresh pull requests" title="Refresh">
        <Refresh className="size-3.5" aria-hidden="true" />
      </button>
      <button type="button" onClick={onOpenReference} className={ICON_BUTTON} aria-label="Open a pull request by number or URL" title="Open a pull request in AutoPR">
        <Plus className="size-4" aria-hidden="true" />
      </button>
      {page && githubUrl ? (
        <a href={`${githubUrl}/pulls`} target="_blank" rel="noreferrer" className={ICON_BUTTON} aria-label="Open pull requests on GitHub" title="Open on GitHub">
          <GitHubLogo className="size-3.5" aria-hidden="true" />
        </a>
      ) : null}
    </header>
  );
}

function PanelDetail({
  projectId,
  selectedNumber,
  currentPullRequestNumber,
  onFixChecks,
  fixChecksDisabled,
  onBack,
  onOpenInAutoPR,
}: {
  projectId: string;
  selectedNumber: number;
  currentPullRequestNumber?: number;
  onFixChecks?: (pullRequestNumber: number, checkNames: string[]) => void;
  fixChecksDisabled?: boolean;
  onBack: () => void;
  onOpenInAutoPR: () => void;
}) {
  return (
    <div className="min-h-0 flex-1">
      <PullRequestDetail
        key={selectedNumber}
        projectId={projectId}
        number={selectedNumber}
        onBack={onBack}
        onOpenInAutoPR={onOpenInAutoPR}
        onFixChecks={onFixChecks && currentPullRequestNumber === selectedNumber
          ? (checkNames) => onFixChecks(selectedNumber, checkNames)
          : undefined}
        fixChecksDisabled={fixChecksDisabled}
      />
    </div>
  );
}

function PageLayout({
  projectId,
  selectedNumber,
  hasPulls,
  listHeader,
  list,
  onSelectPullRequest,
  onOpenMostRecent,
  onOpenInAutoPR,
}: {
  projectId: string;
  selectedNumber?: number;
  hasPulls: boolean;
  listHeader: ReactNode;
  list: ReactNode;
  onSelectPullRequest: (number: number | undefined) => void;
  onOpenMostRecent: () => void;
  onOpenInAutoPR: (number: number) => void;
}) {
  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[minmax(320px,0.9fr)_minmax(0,1.1fr)]">
      <aside className={cn("flex min-h-0 flex-col border-r border-border max-md:border-r-0", selectedNumber !== undefined && "max-md:hidden")}>
        {listHeader}
        {list}
      </aside>
      <section className={cn("min-h-0", selectedNumber === undefined && "max-md:hidden")}>
        {selectedNumber !== undefined ? (
          <PullRequestDetail key={selectedNumber} projectId={projectId} number={selectedNumber} onBack={() => onSelectPullRequest(undefined)} backOnlyOnMobile onOpenInAutoPR={() => onOpenInAutoPR(selectedNumber)} />
        ) : (
          <EmptySelection hasPulls={hasPulls} onOpenMostRecent={onOpenMostRecent} />
        )}
      </section>
    </div>
  );
}

function EmptySelection({ hasPulls, onOpenMostRecent }: { hasPulls: boolean; onOpenMostRecent: () => void }) {
  return (
    <div className="grid h-full place-items-center px-8 text-center">
      <div className="max-w-sm">
        <GitPullRequest className="mx-auto size-6 text-muted-foreground/45" aria-hidden="true" />
        <h2 className="mt-4 text-base font-medium text-foreground">Select a pull request to review</h2>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">Read the description, check CI, inspect every changed file, and merge without leaving AutoPR.</p>
        {hasPulls ? <button type="button" onClick={onOpenMostRecent} className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-xs text-foreground hover:bg-[color:var(--project-panel-soft)]">Open most recent <ArrowUpRight className="size-3.5" aria-hidden="true" /></button> : null}
      </div>
    </div>
  );
}

function usePullRequestSelection(
  initialPullRequestNumber: number | undefined,
  currentPullRequestNumber: number | undefined,
  onSelectPullRequest: ((number: number | undefined) => void) | undefined,
) {
  const [selectedOverride, setSelectedOverride] = useState<number | null | undefined>(initialPullRequestNumber);
  const selectedNumber = onSelectPullRequest || selectedOverride === undefined ? currentPullRequestNumber : selectedOverride ?? undefined;
  const selectPullRequest = (number: number | undefined) => {
    if (onSelectPullRequest) onSelectPullRequest(number);
    else setSelectedOverride(number ?? null);
  };
  return { selectedNumber, selectPullRequest };
}

export function PullRequestWorkspace({
  projectId,
  currentPullRequestNumber,
  initialPullRequestNumber,
  onSelectPullRequest,
  onFixChecks,
  fixChecksDisabled,
  variant = "page",
}: {
  projectId: string;
  currentPullRequestNumber?: number;
  initialPullRequestNumber?: number;
  onSelectPullRequest?: (number: number | undefined) => void;
  onFixChecks?: (pullRequestNumber: number, checkNames: string[]) => void;
  fixChecksDisabled?: boolean;
  variant?: "page" | "panel";
}) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<PullRequestFilter>("open");
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const { selectedNumber, selectPullRequest } = usePullRequestSelection(initialPullRequestNumber, currentPullRequestNumber, onSelectPullRequest);
  const [openReference, setOpenReference] = useState<string>();
  const panelShowingDetail = variant === "panel" && selectedNumber !== undefined;
  const openQuery = useProjectOpenPullRequests(projectId, !panelShowingDetail);
  const allQuery = useProjectPullRequests(projectId, !panelShowingDetail);
  const openData = openQuery.error ? undefined : openQuery.data;
  const allData = allQuery.error ? undefined : allQuery.data;
  const project = (openData ?? allData)?.project;
  const pulls = useMemo(() => pullRequestList(openData, allData?.pulls), [openData, allData]);
  const detailFetches = useIsFetching({
    queryKey: ["project", projectId, "pull", selectedNumber],
    predicate: (query) => query.getObserversCount() > 0,
  });
  const refreshing = openQuery.isFetching || allQuery.isFetching || detailFetches > 0;
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["project", projectId, "pulls"] });
    if (selectedNumber !== undefined) {
      void queryClient.invalidateQueries({ queryKey: ["project", projectId, "pull", selectedNumber] });
    }
  };
  const closeSearch = () => {
    setSearch("");
    setSearchOpen(false);
  };
  const list = (
    <ListState
      isPending={!project && (openQuery.isPending || allQuery.isPending)}
      error={project ? null : allQuery.error}
      onRetry={refresh}
    >
      <PullList
        list={pulls}
        error={allQuery.error}
        repoFullName={project?.repoFullName}
        selectedNumber={selectedNumber}
        filter={filter}
        query={search}
        searchOpen={searchOpen}
        onFilter={setFilter}
        onQuery={setSearch}
        onCloseSearch={closeSearch}
        onSelect={(pull) => selectPullRequest(pull.number)}
        onRetry={refresh}
      />
    </ListState>
  );

  const listHeader = (
    <ListHeader
      page={variant === "page"}
      refreshing={refreshing}
      searchOpen={searchOpen}
      githubUrl={project?.githubUrl}
      onToggleSearch={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
      onRefresh={refresh}
      onOpenReference={() => setOpenReference("")}
    />
  );

  return (
    <div className={cn("flex h-full min-h-0 flex-col bg-background text-foreground", variant === "page" && "pull-request-workspace")}>
      {variant === "panel" ? (
        panelShowingDetail ? (
          <PanelDetail
            projectId={projectId}
            selectedNumber={selectedNumber}
            currentPullRequestNumber={currentPullRequestNumber}
            onFixChecks={onFixChecks}
            fixChecksDisabled={fixChecksDisabled}
            onBack={() => selectPullRequest(undefined)}
            onOpenInAutoPR={() => setOpenReference(String(selectedNumber))}
          />
        ) : <>{listHeader}{list}</>
      ) : (
        <PageLayout
          projectId={projectId}
          selectedNumber={selectedNumber}
          hasPulls={pulls.latestNumber !== undefined}
          listHeader={listHeader}
          list={list}
          onSelectPullRequest={selectPullRequest}
          onOpenMostRecent={() => selectPullRequest(pulls.latestNumber)}
          onOpenInAutoPR={(number) => setOpenReference(String(number))}
        />
      )}

      <OpenGithubPullRequestDialog projectId={projectId} open={openReference !== undefined} onOpenChange={(open) => { if (!open) setOpenReference(undefined); }} initialReference={openReference ?? ""} />
    </div>
  );
}
