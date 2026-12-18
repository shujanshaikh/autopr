import { cn } from "@autopr/ui/lib/utils";
import type { ThreadDiffEntry } from "@autopr/shared/thread-diff";
import { ChevronRight, CircleAlert, GitCompareArrows, GitPullRequest } from "lucide-react";
import { useMemo, type ReactNode } from "react";

import { FileTypeIcon, pathParts } from "#/lib/file-type-icon";
import type { ThreadDiffPanelTabKind, ThreadPanelTabDefinition } from "./thread-diff-panel";
import { ThreadSubagentList, type OpenSubagent, type ThreadSubagent } from "./thread-subagents";

export function DiffTotals({ additions, deletions, className }: { additions: number; deletions: number; className?: string }) {
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1.5 font-mono text-[11.5px] tabular-nums", className)}>
      {additions > 0 || deletions === 0 ? <span className="text-[color:var(--cohere-deep-green)] dark:text-[color:var(--cohere-pale-green)]">+{additions}</span> : null}
      {deletions > 0 ? <span className="text-[color:var(--cohere-coral)]">−{deletions}</span> : null}
    </span>
  );
}

function PanelMessage({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-8 pb-10 text-center">
      <span className="inline-flex size-11 items-center justify-center rounded-xl border border-border/70 bg-foreground/[0.03]">
        {icon}
      </span>
      <div className="max-w-[280px] space-y-1">
        <p className="text-sm font-medium text-foreground/85">{title}</p>
        <div className="text-[13px] leading-relaxed text-muted-foreground">{children}</div>
      </div>
    </div>
  );
}

export function ThreadDiffEmptyState({ scopeLabel, branch, noTurns = false }: { scopeLabel: string; branch: boolean; noTurns?: boolean }) {
  const icon = <GitCompareArrows className="size-5 text-muted-foreground/70" strokeWidth={1.5} aria-hidden="true" />;
  if (noTurns) {
    return <PanelMessage icon={icon} title="No turns recorded yet">Each message you send from now on records a turn you can review here.</PanelMessage>;
  }
  return branch
    ? <PanelMessage icon={icon} title="No changes yet">Files the agent edits in this thread show up here as it works.</PanelMessage>
    : <PanelMessage icon={icon} title={`No changes in ${scopeLabel.toLowerCase()}`}>Pick another view from the menu above.</PanelMessage>;
}

export function ThreadDiffErrorState({ title = "Could not read the changes", message, onRetry }: { title?: string; message?: string; onRetry: () => void }) {
  return (
    <PanelMessage icon={<CircleAlert className="size-5 text-muted-foreground/70" strokeWidth={1.5} aria-hidden="true" />} title={title}>
      <p>{message ?? "The machine did not answer."}</p>
      <button type="button" onClick={onRetry} className="mt-3 inline-flex h-7 items-center rounded-md border border-border px-2.5 text-xs text-foreground hover:bg-foreground/[0.04]">
        Try again
      </button>
    </PanelMessage>
  );
}

type OverviewFile = {
  file: string;
  entry: ThreadDiffEntry;
  additions: number;
  deletions: number;
  status: ThreadDiffEntry["status"];
};

export function groupEntriesByFile(entries: ThreadDiffEntry[]): OverviewFile[] {
  const files = new Map<string, OverviewFile & { firstStatus: ThreadDiffEntry["status"] }>();
  for (const entry of entries) {
    const current = files.get(entry.file) ?? { file: entry.file, entry, additions: 0, deletions: 0, status: entry.status, firstStatus: entry.status };
    current.additions += entry.additions;
    current.deletions += entry.deletions;
    current.status = entry.status === "deleted" ? "deleted" : current.firstStatus === "added" ? "added" : "modified";
    files.set(entry.file, current);
  }
  return [...files.values()];
}

function OverviewSectionHeading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="mb-2 flex min-h-5 items-center gap-2 px-1">
      <h3 className="text-[13px] font-medium text-foreground">{title}</h3>
      {children}
    </div>
  );
}

export function ThreadPanelOverview({
  entries,
  loading,
  pullRequestNumber,
  tools,
  subagents,
  onOpenFile,
  onOpenTab,
  onOpenSubagent,
}: {
  entries: ThreadDiffEntry[];
  loading: boolean;
  pullRequestNumber?: number;
  tools: ThreadPanelTabDefinition[];
  subagents?: ReadonlyArray<ThreadSubagent> | undefined;
  onOpenFile: (entry: ThreadDiffEntry) => void;
  onOpenTab: (kind: ThreadDiffPanelTabKind) => void;
  onOpenSubagent?: OpenSubagent | undefined;
}) {
  const files = useMemo(() => groupEntriesByFile(entries), [entries]);
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);

  return (
    <div className="minimal-scrollbar min-h-0 flex-1 overflow-y-auto bg-background">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-7 px-4 py-5">
        <section aria-label="Changed files">
          <OverviewSectionHeading title="Changes">
            {files.length > 0 ? (
              <>
                <span className="text-xs tabular-nums text-muted-foreground">{files.length} {files.length === 1 ? "file" : "files"}</span>
                <DiffTotals additions={additions} deletions={deletions} className="ml-auto" />
              </>
            ) : null}
          </OverviewSectionHeading>
          {files.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border/70 px-4 py-6 text-center text-[13px] text-muted-foreground">
              {loading ? "Reading changes…" : "No file changes in this thread yet."}
            </p>
          ) : (
            <ul className="overflow-hidden rounded-lg border border-border/70">
              {files.map((file) => {
                const { name, dir } = pathParts(file.file);
                return (
                  <li key={file.file} className="border-b border-border/50 last:border-b-0">
                    <button
                      type="button"
                      onClick={() => onOpenFile(file.entry)}
                      title={file.file}
                      className="group flex h-9 w-full items-center gap-2.5 px-3 text-left transition-colors hover:bg-foreground/[0.04] focus-visible:bg-foreground/[0.04] focus-visible:outline-none"
                    >
                      <FileTypeIcon file={file.file} className="size-4 shrink-0 [&>svg]:size-4" />
                      <span className="min-w-0 flex-1 truncate text-[13px]">
                        <span className={cn("text-foreground/90", file.status === "deleted" && "text-muted-foreground line-through")}>{name}</span>
                        {dir ? <span className="ml-2 text-muted-foreground/70">{dir}</span> : null}
                      </span>
                      {file.status === "added" ? (
                        <span className="shrink-0 rounded-[4px] bg-[color:color-mix(in_srgb,var(--cohere-pale-green)_14%,transparent)] px-1.5 py-px text-[10.5px] font-medium text-[color:var(--cohere-deep-green)] dark:text-[color:var(--cohere-pale-green)]">New</span>
                      ) : null}
                      <DiffTotals additions={file.additions} deletions={file.deletions} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {pullRequestNumber ? (
          <section aria-label="Pull request">
            <OverviewSectionHeading title="Pull request" />
            <button
              type="button"
              onClick={() => onOpenTab("pull-request")}
              className="group flex h-10 w-full items-center gap-2.5 rounded-lg border border-border/70 px-3 text-left transition-colors hover:bg-foreground/[0.04] focus-visible:bg-foreground/[0.04] focus-visible:outline-none"
            >
              <GitPullRequest className="size-4 shrink-0 text-[color:var(--project-selected-strong)]" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-[13px] text-foreground/90">Pull request #{pullRequestNumber}</span>
              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/50 group-hover:text-foreground" aria-hidden="true" />
            </button>
          </section>
        ) : null}

        {subagents && subagents.length > 0 ? (
          <section aria-label="Subagents">
            <OverviewSectionHeading title="Subagents">
              <span className="text-xs tabular-nums text-muted-foreground">{subagents.length}</span>
            </OverviewSectionHeading>
            <div className="rounded-lg border border-border/70 px-3 py-1">
              <ThreadSubagentList subagents={subagents} onOpen={onOpenSubagent} />
            </div>
          </section>
        ) : null}

        {tools.length > 0 ? (
          <section aria-label="Open in panel">
            <OverviewSectionHeading title="Open in panel" />
            <div className="grid grid-cols-1 gap-2 min-[520px]:grid-cols-2">
              {tools.map((tool) => {
                const Icon = tool.icon;
                return (
                  <button
                    key={tool.kind}
                    type="button"
                    onClick={() => onOpenTab(tool.kind)}
                    className="group flex items-center gap-3 rounded-lg border border-border/70 px-3 py-2.5 text-left transition-colors hover:bg-foreground/[0.04] focus-visible:bg-foreground/[0.04] focus-visible:outline-none"
                  >
                    <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-md bg-foreground/[0.05] text-muted-foreground group-hover:text-foreground">
                      <Icon className="size-4" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-foreground/90">{tool.label}</span>
                      <span className="block truncate text-xs text-muted-foreground">{tool.description}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

function ThreadDiffSkeletonRow({ delay }: { delay: number }) {
  return (
    <li className="flex items-center gap-2.5 px-2 py-2.5" style={{ animationDelay: `${delay}ms` }}>
      <span className="size-4 shrink-0 animate-pulse rounded-[2px] bg-muted/80" />
      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="h-2.5 animate-pulse rounded-sm bg-muted" style={{ width: `${55 + ((delay * 7) % 30)}%` }} />
        <span className="h-2 animate-pulse rounded-sm bg-muted/60" style={{ width: `${30 + ((delay * 5) % 25)}%` }} />
      </span>
      <span className="flex shrink-0 items-center gap-1">
        {Array.from({ length: 5 }).map((_, i) => <span key={i} className="size-1.5 animate-pulse rounded-[1px] bg-muted/60" style={{ animationDelay: `${i * 60}ms` }} />)}
      </span>
    </li>
  );
}

function ThreadDiffLoadingDiff() {
  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="border-b border-border/40 px-3 pb-2.5 pt-2.5">
        <div className="flex items-center gap-2">
          <span className="size-3.5 animate-pulse rounded-[2px] bg-muted" />
          <span className="h-3.5 w-16 animate-pulse rounded-sm bg-muted" />
          <span className="ml-auto h-2.5 w-14 animate-pulse rounded-sm bg-muted" />
        </div>
        <div className="mt-2 space-y-1.5">
          <span className="block h-2 w-2/3 animate-pulse rounded-sm bg-muted/60" />
          <span className="block h-2.5 w-4/5 animate-pulse rounded-sm bg-muted" />
        </div>
      </div>
      <div className="space-y-1.5 p-3">
        {Array.from({ length: 9 }).map((_, i) => (
          <span key={i} className="block h-2.5 animate-pulse rounded-sm bg-muted/70" style={{ width: `${[92, 78, 60, 84, 45, 70, 88, 52, 66][i]}%`, animationDelay: `${i * 70}ms` }} />
        ))}
      </div>
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-center gap-2 border-t border-border/40 bg-background/90 px-3 py-2.5 backdrop-blur-sm">
        <span className="inline-flex size-1.5 rounded-full bg-foreground/50" />
        <span className="text-xs text-muted-foreground">Computing diff…</span>
      </div>
    </div>
  );
}

export function ThreadDiffLoadingList() {
  return (
    <div className="grid min-h-0 flex-1 grid-rows-[minmax(120px,min(240px,38%))_minmax(0,1fr)] overflow-hidden">
      <div className="minimal-scrollbar min-h-0 overflow-hidden border-b border-border/40 p-2">
        <ul className="space-y-px">
          {Array.from({ length: 4 }).map((_, i) => <ThreadDiffSkeletonRow key={i} delay={i * 80} />)}
        </ul>
      </div>
      <ThreadDiffLoadingDiff />
    </div>
  );
}
