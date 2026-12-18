import { Button } from "@autopr/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import { cn } from "@autopr/ui/lib/utils";
import { formatRelativeTime } from "@autopr/shared/relative-time";
import type { ThreadDiffCommit, ThreadDiffScope, ThreadDiffTurn } from "@autopr/shared/thread-diff";
import { Check, ChevronDown, Refresh } from "@autopr/ui/components/icons";
import type { ReactNode } from "react";

export function threadDiffScopeLabel(scope: ThreadDiffScope, turns: ThreadDiffTurn[]) {
  switch (scope.kind) {
    case "branch": return "Changes";
    case "uncommitted": return "Uncommitted";
    case "commit": return `Commit ${scope.sha.slice(0, 7)}`;
    case "turn": {
      if (scope.id === "latest") return "Latest turn";
      const index = turns.findIndex((turn) => turn.id === scope.id);
      return index === -1 ? "Turn" : `Turn ${index + 1}`;
    }
  }
}

function sameScope(a: ThreadDiffScope, b: ThreadDiffScope) {
  if (a.kind !== b.kind) return false;
  if (a.kind === "turn" && b.kind === "turn") return a.id === b.id;
  if (a.kind === "commit" && b.kind === "commit") return a.sha === b.sha;
  return true;
}

const ITEM = "gap-2.5 rounded-md py-1.5 text-[13px]";

function ScopeItem({ selected, onSelect, children }: { selected: boolean; onSelect: () => void; children: ReactNode }) {
  return (
    <DropdownMenuItem onClick={onSelect} className={ITEM}>
      <Check className={cn("size-3.5", selected ? "opacity-100" : "opacity-0")} aria-hidden="true" />
      {children}
    </DropdownMenuItem>
  );
}

function ScopeSubmenuItem({ selected, onSelect, title, detail }: { selected: boolean; onSelect: () => void; title: string; detail: string }) {
  return (
    <DropdownMenuItem onClick={onSelect} className={cn(ITEM, "items-start")}>
      <Check className={cn("mt-0.5 size-3.5", selected ? "opacity-100" : "opacity-0")} aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-foreground">{title}</span>
        <span className="block truncate text-xs text-muted-foreground">{detail}</span>
      </span>
    </DropdownMenuItem>
  );
}

export function ThreadDiffScopeMenu({
  scope,
  turns,
  commits,
  onScopeChange,
}: {
  scope: ThreadDiffScope;
  turns: ThreadDiffTurn[];
  commits: ThreadDiffCommit[];
  onScopeChange: (scope: ThreadDiffScope) => void;
}) {
  const newestTurns = turns.map((turn, index) => ({ turn, number: index + 1 })).reverse();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            className="h-7 shrink-0 gap-1 rounded-md px-2 text-[13px] font-medium text-foreground/90 hover:text-foreground aria-expanded:bg-foreground/[0.07]"
            aria-label="Choose which changes to show"
          />
        }
      >
        {threadDiffScopeLabel(scope, turns)}
        <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={6} className="w-52 rounded-[var(--radius-xl)] p-1 shadow-lg">
        <ScopeItem selected={scope.kind === "branch"} onSelect={() => onScopeChange({ kind: "branch" })}>Changes</ScopeItem>
        <ScopeItem selected={scope.kind === "uncommitted"} onSelect={() => onScopeChange({ kind: "uncommitted" })}>Uncommitted</ScopeItem>
        <ScopeItem selected={scope.kind === "turn" && scope.id === "latest"} onSelect={() => onScopeChange({ kind: "turn", id: "latest" })}>Latest turn</ScopeItem>
        <DropdownMenuSeparator className="my-1 bg-foreground/10" />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className={cn(ITEM, "pl-8")} disabled={turns.length === 0}>Turn</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-80 w-72 rounded-[var(--radius-xl)] p-1 shadow-lg">
            {newestTurns.map(({ turn, number }) => (
              <ScopeSubmenuItem
                key={turn.id}
                selected={sameScope(scope, { kind: "turn", id: turn.id })}
                onSelect={() => onScopeChange({ kind: "turn", id: turn.id })}
                title={`Turn ${number}`}
                detail={`${formatRelativeTime(turn.startedAt)} · ${turn.label}`}
              />
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className={cn(ITEM, "pl-8")} disabled={commits.length === 0}>Commits</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-80 w-72 rounded-[var(--radius-xl)] p-1 shadow-lg">
            {commits.map((commit) => (
              <ScopeSubmenuItem
                key={commit.sha}
                selected={sameScope(scope, { kind: "commit", sha: commit.sha })}
                onSelect={() => onScopeChange({ kind: "commit", sha: commit.sha })}
                title={commit.subject || commit.sha.slice(0, 7)}
                detail={`${commit.sha.slice(0, 7)} · ${formatRelativeTime(commit.committedAt)}`}
              />
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ThreadDiffRefreshButton({
  refreshing,
  outdated,
  autoRefresh,
  onRefresh,
}: {
  refreshing: boolean;
  outdated: boolean;
  autoRefresh: boolean;
  onRefresh: () => void;
}) {
  const label = refreshing
    ? "Refreshing changes"
    : outdated && !autoRefresh ? "New changes · Refresh" : "Refresh changes";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={label}
            aria-busy={refreshing}
            disabled={refreshing}
            onClick={onRefresh}
            className="relative size-7 rounded-md text-muted-foreground hover:text-foreground disabled:opacity-40"
          >
            <Refresh className="size-3.5" aria-hidden="true" />
            {outdated && !autoRefresh && !refreshing ? (
              <span className="absolute right-1 top-1 size-1.5 rounded-full bg-[color:var(--project-selected-strong)]" aria-hidden="true" />
            ) : null}
          </Button>
        }
      />
      <TooltipContent side="bottom" sideOffset={8}>
        {label}
        <span className="ml-1.5 text-muted-foreground">{autoRefresh ? "Auto-refresh on" : "Auto-refresh off"}</span>
      </TooltipContent>
    </Tooltip>
  );
}
