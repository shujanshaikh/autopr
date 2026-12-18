export const MAX_THREAD_TABS = 12;
export const THREAD_TABS_STORAGE_KEY = "autopr.threadTabs";

export interface ThreadTab {
  readonly projectId: string;
  readonly threadId: string;
}

function isThreadTab(value: unknown): value is ThreadTab {
  return typeof value === "object"
    && value !== null
    && typeof Reflect.get(value, "projectId") === "string"
    && typeof Reflect.get(value, "threadId") === "string";
}

export function parseThreadTabs(raw: string | null) {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(isThreadTab).map(({ projectId, threadId }) => ({ projectId, threadId })).slice(-MAX_THREAD_TABS)
      : [];
  } catch {
    return [];
  }
}

export function withThreadTab(tabs: readonly ThreadTab[], tab: ThreadTab) {
  if (tabs.some((open) => open.threadId === tab.threadId)) return tabs;
  return [...tabs, tab].slice(-MAX_THREAD_TABS);
}

export function withoutThreadTab(tabs: readonly ThreadTab[], threadId: string) {
  const index = tabs.findIndex((tab) => tab.threadId === threadId);
  if (index === -1) return { tabs, neighbor: undefined };
  const remaining = tabs.filter((tab) => tab.threadId !== threadId);
  return { tabs: remaining, neighbor: remaining[index] ?? remaining[index - 1] };
}

export function knownThreadTabs(tabs: readonly ThreadTab[], checkedIds: ReadonlySet<string>, knownIds: ReadonlySet<string>) {
  const missing = (tab: ThreadTab) => checkedIds.has(tab.threadId) && !knownIds.has(tab.threadId);
  return tabs.some(missing) ? tabs.filter((tab) => !missing(tab)) : tabs;
}

export function recentThreadTabIds(tabs: readonly ThreadTab[], activeThreadId?: string) {
  const recent = tabs.map((tab) => tab.threadId).reverse();
  if (!activeThreadId || !recent.includes(activeThreadId)) return recent;
  return [activeThreadId, ...recent.filter((threadId) => threadId !== activeThreadId)];
}
