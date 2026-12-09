import { activeRun, type ThreadRun } from "@autopr/shared/thread-run";
import { isThreadSettled } from "@autopr/shared/thread-settled";

export const SETTLED_INITIAL_COUNT = 10;
export const SETTLED_PAGE_COUNT = 25;

export interface SidebarThreadRecord {
  threadId: string;
  projectId: string;
  title?: string;
  createdAt: number;
  updatedAt: number;
  run?: ThreadRun;
  pinnedAt?: number;
  unreadAt?: number;
  snoozedUntil?: number;
  settledOverride?: "settled" | "active";
  settledAt?: number;
  pullRequest?: { imported?: { state: "open" | "closed" | "merged" } };
}

export function partitionSidebarThreads<T extends SidebarThreadRecord>(
  threads: readonly T[],
  options: {
    search: string;
    now?: number;
  },
): { pinned: T[]; active: T[]; snoozed: T[]; settled: T[] } {
  const normalizedSearch = options.search.trim().toLocaleLowerCase();
  const visible = threads.filter((thread) => {
    if (!normalizedSearch) return true;
    return `${thread.title ?? ""} ${thread.threadId}`
      .toLocaleLowerCase()
      .includes(normalizedSearch);
  });
  const active: T[] = [];
  const pinned: T[] = [];
  const snoozed: T[] = [];
  const settled: T[] = [];

  for (const thread of visible) {
    if (
      !activeRun(thread)
      && thread.snoozedUntil
      && thread.snoozedUntil > (options.now ?? Date.now())
    ) {
      snoozed.push(thread);
    } else if (isThreadSettled(thread, options.now)) {
      settled.push(thread);
    } else if (thread.pinnedAt) {
      pinned.push(thread);
    } else {
      active.push(thread);
    }
  }

  pinned.sort(
    (left, right) => (right.pinnedAt ?? 0) - (left.pinnedAt ?? 0)
      || right.createdAt - left.createdAt
      || left.threadId.localeCompare(right.threadId),
  );
  active.sort(
    (left, right) => right.createdAt - left.createdAt || left.threadId.localeCompare(right.threadId),
  );
  snoozed.sort(
    (left, right) => (left.snoozedUntil ?? 0) - (right.snoozedUntil ?? 0)
      || left.threadId.localeCompare(right.threadId),
  );
  settled.sort(
    (left, right) => right.updatedAt - left.updatedAt || left.threadId.localeCompare(right.threadId),
  );
  return { pinned, active, snoozed, settled };
}

export interface SnoozePreset {
  id: "hour" | "three-hours" | "evening" | "tomorrow" | "next-week";
  label: string;
  whenLabel: string;
  snoozedUntil: number;
}

const HOUR_MS = 60 * 60 * 1_000;

function atLocalHour(date: Date, hour: number) {
  const result = new Date(date);
  result.setHours(hour, 0, 0, 0);
  return result;
}

function addLocalDays(date: Date, days: number) {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function formatSnoozeTime(date: Date) {
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export function resolveSnoozePresets(now: Date): readonly SnoozePreset[] {
  const inAnHour = new Date(now.getTime() + HOUR_MS);
  const inThreeHours = new Date(now.getTime() + 3 * HOUR_MS);
  const presets: SnoozePreset[] = [
    {
      id: "hour",
      label: "In 1 hour",
      whenLabel: formatSnoozeTime(inAnHour),
      snoozedUntil: inAnHour.getTime(),
    },
    {
      id: "three-hours",
      label: "In 3 hours",
      whenLabel: formatSnoozeTime(inThreeHours),
      snoozedUntil: inThreeHours.getTime(),
    },
  ];

  const evening = atLocalHour(now, 18);
  if (evening.getTime() - now.getTime() > HOUR_MS) {
    presets.push({
      id: "evening",
      label: "This evening",
      whenLabel: formatSnoozeTime(evening),
      snoozedUntil: evening.getTime(),
    });
  }

  const tomorrow = atLocalHour(addLocalDays(now, 1), 9);
  presets.push({
    id: "tomorrow",
    label: "Tomorrow",
    whenLabel: formatSnoozeTime(tomorrow),
    snoozedUntil: tomorrow.getTime(),
  });

  const daysUntilMonday = (1 - now.getDay() + 7) % 7 || 7;
  const nextWeek = atLocalHour(addLocalDays(now, daysUntilMonday), 9);
  presets.push({
    id: "next-week",
    label: "Next week",
    whenLabel: `${nextWeek.toLocaleDateString(undefined, { weekday: "short" })} ${formatSnoozeTime(nextWeek)}`,
    snoozedUntil: nextWeek.getTime(),
  });

  return presets;
}

export function resolveNewThreadProjectId(
  projects: readonly { projectId: string }[],
  options: { activeProjectId?: string },
): string | null {
  if (
    options.activeProjectId &&
    projects.some((project) => project.projectId === options.activeProjectId)
  ) {
    return options.activeProjectId;
  }
  return projects[0]?.projectId ?? null;
}

export type SidebarThreadActivity = "working" | "failed" | "needs_you" | "waiting" | "idle";

export function sidebarThreadActivity(thread: {
  run?: ThreadRun;
  lastRun?: { issue?: unknown };
  autopilot?: { enabled: boolean; needsUser?: boolean; readiness?: { status: string } };
}): SidebarThreadActivity {
  if (activeRun(thread)) return "working";
  if (thread.lastRun?.issue) return "failed";
  if (!thread.autopilot?.enabled) return "idle";
  if (thread.autopilot.needsUser) return "needs_you";
  return thread.autopilot.readiness?.status === "waiting" ? "waiting" : "idle";
}

export type SidebarPullRequestSignal = "checks" | "failing" | "ready";

export function sidebarPullRequestSignal(thread: {
  pullRequest?: { imported?: { state: "open" | "closed" | "merged" } };
  gitStatusInvalidatedAt?: number;
  gitStatus?: {
    checkedAt: number;
    pullRequest?: {
      state: string;
      draft: boolean;
      checks?: { total: number; passed: number; failed: number; pending: number; truncated: boolean };
    };
  };
}): SidebarPullRequestSignal | undefined {
  const status = thread.gitStatus;
  const pullRequest = status?.pullRequest;
  if (!status || pullRequest?.state !== "open" || (thread.pullRequest?.imported && thread.pullRequest.imported.state !== "open")) {
    return undefined;
  }
  if ((thread.gitStatusInvalidatedAt ?? 0) > status.checkedAt) return undefined;
  const checks = pullRequest.checks;
  if (!checks || checks.total === 0) return undefined;
  if (checks.failed > 0) return "failing";
  if (checks.pending > 0) return "checks";
  if (checks.truncated || checks.passed === 0) return undefined;
  return pullRequest.draft ? undefined : "ready";
}

export type SidebarShortcut =
  | { kind: "search" }
  | { kind: "new-thread" }
  | { kind: "settings" }
  | { kind: "jump"; index: number }
  | { kind: "step"; delta: 1 | -1 };

export function sidebarShortcut(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  target: { editable: boolean; inDialog: boolean } = { editable: false, inDialog: false },
): SidebarShortcut | undefined {
  if (target.inDialog) return undefined;
  const modifier = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();
  if (modifier && key === "k") return { kind: "search" };
  if (modifier && event.shiftKey && !event.altKey && key === "o") return { kind: "new-thread" };
  if (modifier && !event.shiftKey && !event.altKey && event.key === ",") return { kind: "settings" };
  if (modifier && event.altKey && !event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
    return { kind: "step", delta: event.key === "ArrowUp" ? -1 : 1 };
  }
  const digit = /^Digit([1-9])$/.exec(event.code)?.[1] ?? (/^[1-9]$/.test(event.key) ? event.key : undefined);
  if (digit && !event.shiftKey && modifier !== event.altKey && (modifier || !target.editable)) {
    return { kind: "jump", index: Number(digit) - 1 };
  }
  return undefined;
}

export function steppedThreadIndex(count: number, activeIndex: number, delta: 1 | -1) {
  if (count === 0) return undefined;
  if (activeIndex < 0) return delta === 1 ? 0 : count - 1;
  return Math.min(count - 1, Math.max(0, activeIndex + delta));
}
