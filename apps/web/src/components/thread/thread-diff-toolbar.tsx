import { Button } from "@autopr/ui/components/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "@autopr/ui/components/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import { cn } from "@autopr/ui/lib/utils";
import { CheckCheck, Columns2, GitBranch, RefreshCw, Rows3, SlidersHorizontal, TextSearch, TextWrap, X } from "lucide-react";

import { usePierreDiffPreferences, type PierreDiffStyle } from "#/components/ai-elements/pierre-diff-view";
import type { ThreadDiffState } from "#/lib/thread-git-status-query";
import type { ThreadDiffEntry, ThreadDiffScope } from "@autopr/shared/thread-diff";
import { DiffTotals } from "./thread-diff-panel-states";
import { ThreadDiffRefreshButton, ThreadDiffScopeMenu } from "./thread-diff-scope-menu";

const DIFF_LAYOUT_OPTIONS: Array<{
  value: PierreDiffStyle;
  label: string;
  icon: typeof GitBranch;
}> = [
  { value: "unified", label: "Unified", icon: Rows3 },
  { value: "split", label: "Split", icon: Columns2 },
];

type DiffPreferences = ReturnType<typeof usePierreDiffPreferences>;

function MarkAllViewedButton({ allEntriesViewed, onToggle }: { allEntriesViewed: boolean; onToggle: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-pressed={allEntriesViewed}
            aria-label={allEntriesViewed ? "Mark all files unviewed" : "Mark all files viewed"}
            onClick={onToggle}
            className={cn(
              "size-7 rounded-md text-muted-foreground hover:text-foreground",
              allEntriesViewed && "text-[color:var(--project-selected-strong)] hover:text-[color:var(--project-selected-strong)]",
            )}
          >
            <CheckCheck className="size-4" aria-hidden="true" />
          </Button>
        }
      />
      <TooltipContent side="bottom" sideOffset={8}>
        {allEntriesViewed ? "Mark All Unviewed" : "Mark All Viewed"}
      </TooltipContent>
    </Tooltip>
  );
}

function DiffLayoutToggle({ diffStyle, setDiffStyle }: Pick<DiffPreferences, "diffStyle" | "setDiffStyle">) {
  return (
    <div role="group" aria-label="Diff layout" className="flex items-center gap-0.5 rounded-md bg-foreground/[0.05] p-0.5">
      {DIFF_LAYOUT_OPTIONS.map((option) => {
        const Icon = option.icon;
        const selected = diffStyle === option.value;

        return (
          <Tooltip key={option.value}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-pressed={selected}
                  aria-label={`${option.label} diff`}
                  onClick={() => setDiffStyle(option.value)}
                  className={cn(
                    "inline-flex size-6 items-center justify-center rounded-[5px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]",
                    selected
                      ? "bg-background text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.12)]"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" aria-hidden="true" />
                </button>
              }
            />
            <TooltipContent side="bottom" sideOffset={8}>{option.label}</TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}

function DiffViewOptionsMenu({ autoRefresh, wordWrap, similarChanges, setAutoRefresh, setWordWrap, setSimilarChanges }: Pick<DiffPreferences, "autoRefresh" | "wordWrap" | "similarChanges" | "setAutoRefresh" | "setWordWrap" | "setSimilarChanges">) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button type="button" variant="ghost" size="icon" className="size-7 rounded-md text-muted-foreground hover:text-foreground aria-expanded:bg-foreground/[0.07] aria-expanded:text-foreground" aria-label="Diff view options" />}>
        <SlidersHorizontal className="size-3.5" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="w-56 rounded-[var(--radius-xl)] p-1 shadow-lg">
        <DropdownMenuCheckboxItem checked={autoRefresh} onCheckedChange={setAutoRefresh} className="gap-2.5 rounded-md py-1.5 text-[13px]">
          <RefreshCw className="size-4 text-muted-foreground" aria-hidden="true" />
          Auto-refresh
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem checked={wordWrap} onCheckedChange={setWordWrap} className="gap-2.5 rounded-md py-1.5 text-[13px]">
          <TextWrap className="size-4 text-muted-foreground" aria-hidden="true" />
          Wrap long lines
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem checked={similarChanges} onCheckedChange={setSimilarChanges} className="gap-2.5 rounded-md py-1.5 text-[13px]">
          <TextSearch className="size-4 text-muted-foreground" aria-hidden="true" />
          Highlight word changes
        </DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DiffToolbarSummary({ entriesCount, totals, loading }: { entriesCount: number; totals: { additions: number; deletions: number; files: number }; loading: boolean }) {
  return (
    <p className="flex min-w-0 flex-1 items-center gap-2 text-[13px]">
      {entriesCount > 0 ? (
        <>
          <span className="truncate text-muted-foreground">
            {totals.files} {totals.files === 1 ? "file" : "files"}
          </span>
          <DiffTotals additions={totals.additions} deletions={totals.deletions} />
        </>
      ) : loading ? (
        <span className="truncate text-muted-foreground">Reading changes…</span>
      ) : null}
    </p>
  );
}

type ThreadDiffToolbarProps = {
  diff: ThreadDiffState;
  diffScope: ThreadDiffScope;
  onDiffScopeChange: (scope: ThreadDiffScope) => void;
  entries: ThreadDiffEntry[];
  totals: { additions: number; deletions: number; files: number };
  loading: boolean;
  allEntriesViewed: boolean;
  onViewedEntryIdsChange: (ids: Set<string>) => void;
  preferences: DiffPreferences;
  onClose: () => void;
};

export function ThreadDiffToolbar({ diff, diffScope, onDiffScopeChange, entries, totals, loading, allEntriesViewed, onViewedEntryIdsChange, preferences, onClose }: ThreadDiffToolbarProps) {
  const hasEntries = entries.length > 0;
  return (
    <div className="flex h-10 items-center gap-1.5 border-b border-border/70 pl-1.5 pr-2">
      <ThreadDiffScopeMenu
        scope={diffScope}
        turns={diff.diff?.turns ?? []}
        commits={diff.diff?.commits ?? []}
        onScopeChange={onDiffScopeChange}
      />
      <DiffToolbarSummary entriesCount={entries.length} totals={totals} loading={loading} />

      <div className="flex shrink-0 items-center gap-1">
        <ThreadDiffRefreshButton
          refreshing={diff.refreshing || loading}
          outdated={diff.outdated}
          autoRefresh={preferences.autoRefresh}
          onRefresh={diff.refresh}
        />

        {hasEntries ? (
          <MarkAllViewedButton
            allEntriesViewed={allEntriesViewed}
            onToggle={() => {
              const markViewed = !allEntriesViewed;
              onViewedEntryIdsChange(markViewed ? new Set(entries.map((entry) => entry.id)) : new Set());
            }}
          />
        ) : null}

        {hasEntries ? <DiffLayoutToggle diffStyle={preferences.diffStyle} setDiffStyle={preferences.setDiffStyle} /> : null}

        <DiffViewOptionsMenu
          autoRefresh={preferences.autoRefresh}
          wordWrap={preferences.wordWrap}
          similarChanges={preferences.similarChanges}
          setAutoRefresh={preferences.setAutoRefresh}
          setWordWrap={preferences.setWordWrap}
          setSimilarChanges={preferences.setSimilarChanges}
        />
      </div>

      <Button type="button" variant="ghost" size="icon" className="size-7 lg:hidden" onClick={onClose} aria-label="Close changes panel">
        <X className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  );
}
