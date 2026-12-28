import { activeRun, type ThreadRun } from "@autopr/shared/thread-run";
import { MAX_PILOT_NAME_LENGTH } from "@autopr/shared/pilot";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { cn } from "@autopr/ui/lib/utils";
import { Archive, ArchiveRestore, ChevronDown, ChevronRight, CircleAlert, MoreHorizontal, Pencil, Trash, Undo } from "@autopr/ui/components/icons";
import type { KeyboardEvent, ReactNode } from "react";

import { PilotFace } from "#/components/pilot/pilot-face";

const MENU_ITEM = "gap-2.5 rounded-md px-2 py-1.5 text-[13px]";
const MENU_ICON = "size-4 text-muted-foreground";

export interface SidebarPilot {
  threadId: string;
  title: string;
  run?: ThreadRun;
  unreadAt?: number;
  lastRun?: { issue?: unknown };
  pilot?: { face: string; archivedAt?: number; needsYou?: number };
}

function PilotStatus({
  archived,
  failed,
  needsYou,
  live,
  workingCount,
  crewCount,
}: {
  archived: boolean;
  failed: boolean;
  needsYou: number;
  live: boolean | undefined;
  workingCount: number;
  crewCount: number;
}) {
  if (archived) return "Archived";
  if (failed) {
    return (
      <span className="inline-flex items-center gap-1 text-destructive">
        <CircleAlert className="size-3" aria-hidden="true" />
        Failed
      </span>
    );
  }
  if (needsYou > 0) {
    return (
      <span className="inline-flex items-center gap-1 font-medium text-amber-600 dark:text-amber-400">
        <CircleAlert className="size-3" aria-hidden="true" />
        {needsYou === 1 ? "Needs you" : `${needsYou} need you`}
      </span>
    );
  }
  if (live) return "Working";
  if (workingCount > 0) return `${workingCount} working`;
  if (crewCount > 0) return `${crewCount} crew`;
  return null;
}

function PilotActionsMenu({
  title,
  archived,
  live,
  onRename,
  onArchive,
  onDemote,
  onDelete,
}: {
  title: string;
  archived: boolean;
  live: boolean | undefined;
  onRename: () => void;
  onArchive: (archived: boolean) => void;
  onDemote: () => void;
  onDelete: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={`Actions for Pilot ${title}`}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-[5px] text-sidebar-foreground/50 transition hover:bg-sidebar-foreground/10 hover:text-sidebar-foreground"
          />
        }
      >
        <MoreHorizontal className="size-3.5" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="right" sideOffset={6} className="w-52 rounded-[var(--radius-xl)] p-1 shadow-lg">
        <DropdownMenuItem className={MENU_ITEM} onClick={onRename}>
          <Pencil className={MENU_ICON} />
          Rename Pilot
        </DropdownMenuItem>
        <DropdownMenuItem className={MENU_ITEM} disabled={!archived && live} onClick={() => onArchive(!archived)}>
          {archived ? <ArchiveRestore className={MENU_ICON} /> : <Archive className={MENU_ICON} />}
          {archived ? "Unarchive" : "Archive"}
        </DropdownMenuItem>
        <DropdownMenuItem className={MENU_ITEM} disabled={live} onClick={onDemote}>
          <Undo className={MENU_ICON} />
          Demote to thread
        </DropdownMenuItem>
        <DropdownMenuSeparator className="mx-0 my-1" />
        <DropdownMenuItem className={MENU_ITEM} variant="destructive" onClick={onDelete}>
          <Trash />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function PilotRow({
  pilot,
  saved,
  active,
  expanded,
  crewCount,
  workingCount,
  isRenaming,
  renamingTitle,
  onRenamingTitleChange,
  onCommitRename,
  onCancelRename,
  onToggle,
  onActivate,
  onPrefetch,
  onRename,
  onArchive,
  onDemote,
  onDelete,
  children,
}: {
  pilot: SidebarPilot;
  saved: boolean;
  active: boolean;
  expanded: boolean;
  crewCount: number;
  workingCount: number;
  isRenaming: boolean;
  renamingTitle: string;
  onRenamingTitleChange: (title: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onToggle: () => void;
  onActivate: () => void;
  onPrefetch: () => void;
  onRename: () => void;
  onArchive: (archived: boolean) => void;
  onDemote: () => void;
  onDelete: () => void;
  children: ReactNode;
}) {
  const archived = Boolean(pilot.pilot?.archivedAt);
  const needsYou = pilot.pilot?.needsYou ?? 0;
  const unread = Boolean(pilot.unreadAt);
  const Chevron = expanded ? ChevronDown : ChevronRight;

  const handleRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === "Enter") {
      event.preventDefault();
      onCommitRename();
    } else if (event.key === "Escape") {
      event.preventDefault();
      onCancelRename();
    }
  };

  return (
    <li className="group/pilot list-none">
      <div
        className={cn(
          "relative flex h-9 items-center gap-1.5 rounded-lg pr-2 text-sidebar-foreground/75 transition-colors",
          active ? "bg-sidebar-accent text-sidebar-foreground" : "hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
          crewCount > 0 ? "pl-1" : "pl-2.5",
          archived && !active && "text-sidebar-foreground/45",
        )}
      >
        <button
          type="button"
          aria-label={`Open Pilot ${pilot.title}`}
          onClick={onActivate}
          onPointerEnter={onPrefetch}
          onFocus={onPrefetch}
          className="absolute inset-0 z-0 cursor-pointer rounded-lg outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring/50"
        />
        {crewCount > 0 ? (
          <button
            type="button"
            aria-label={expanded ? `Hide ${pilot.title}'s crew` : `Show ${pilot.title}'s crew`}
            aria-expanded={expanded}
            onClick={onToggle}
            className="relative z-10 inline-flex size-5 shrink-0 items-center justify-center rounded-[5px] text-sidebar-foreground/45 outline-none transition hover:bg-sidebar-foreground/10 hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-sidebar-ring/50"
          >
            <Chevron className="size-3" aria-hidden="true" />
          </button>
        ) : null}
        <div className="pointer-events-none relative z-10 flex min-w-0 flex-1 items-center gap-2">
          <PilotFace face={pilot.pilot?.face} className={cn(archived && "opacity-60")} />
          {isRenaming ? (
            <input
              autoFocus
              value={renamingTitle}
              aria-label="Pilot name"
              maxLength={MAX_PILOT_NAME_LENGTH}
              onChange={(event) => onRenamingTitleChange(event.target.value)}
              onFocus={(event) => event.currentTarget.select()}
              onKeyDown={handleRenameKeyDown}
              onBlur={onCommitRename}
              className="pointer-events-auto min-w-0 flex-1 rounded-[4px] border border-sidebar-border bg-sidebar px-1.5 py-0.5 text-[13px] text-sidebar-foreground outline-none focus:border-sidebar-foreground/40"
            />
          ) : (
            <span className={cn("min-w-0 flex-1 truncate text-[13px] leading-[1.35]", unread ? "font-semibold text-sidebar-foreground" : "font-medium")}>
              {pilot.title}
            </span>
          )}
          <span className="relative flex shrink-0 items-center">
            <span className="flex items-center text-[11px] tabular-nums text-sidebar-foreground/45 transition-opacity group-hover/pilot:opacity-0 group-has-[[data-popup-open]]/pilot:opacity-0">
              <PilotStatus
                archived={archived}
                failed={Boolean(pilot.lastRun?.issue)}
                needsYou={needsYou}
                live={Boolean(activeRun(pilot))}
                workingCount={workingCount}
                crewCount={crewCount}
              />
            </span>
            <span inert={saved} className="pointer-events-auto absolute right-[-4px] opacity-0 transition-opacity group-hover/pilot:opacity-100 group-has-[:focus-visible]/pilot:opacity-100 has-[[data-popup-open]]:opacity-100 pointer-coarse:static pointer-coarse:-my-1 pointer-coarse:-mr-1 pointer-coarse:ml-1 pointer-coarse:opacity-100">
              <PilotActionsMenu
                title={pilot.title}
                archived={archived}
                live={Boolean(activeRun(pilot))}
                onRename={onRename}
                onArchive={onArchive}
                onDemote={onDemote}
                onDelete={onDelete}
              />
            </span>
          </span>
        </div>
      </div>
      {expanded && crewCount > 0 ? (
        <ul className="ml-[13px] mt-1 space-y-1 border-l border-sidebar-border/70 pl-1.5">{children}</ul>
      ) : null}
    </li>
  );
}
