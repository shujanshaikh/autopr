import type { SandboxStreamSurface } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { useAction } from "convex/react";
import { useCallback, useMemo, useSyncExternalStore } from "react";

export const DESKTOP_PREVIEW_HEARTBEAT_MS = 60 * 1_000;
const DESKTOP_URL_LIFETIME_MS = 60 * 1_000;

type DesktopSnapshot = {
  url?: string;
  expiresAt?: number;
  revision: number;
  loading: boolean;
  error?: string;
};

type Listener = () => void;

export function desktopStreamUrl(url: string, theme: string | undefined) {
  const stream = new URL(url);
  stream.searchParams.set("overlay", "0");
  stream.searchParams.set("theme", theme === "dark" ? "dark" : "light");
  return stream.toString();
}

function createDesktopSession(surface: SandboxStreamSurface, onIdle: () => void) {
  const listeners = new Set<Listener>();
  let snapshot: DesktopSnapshot = { revision: 0, loading: false };
  let pending: Promise<void> | undefined;

  const publish = (next: DesktopSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: Listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) onIdle();
      };
    },
    request: (requestUrl: () => Promise<{ url: string }>, force: boolean) => {
      if (!force && snapshot.url && snapshot.expiresAt && Date.now() < snapshot.expiresAt) return Promise.resolve();
      if (pending) return pending;
      publish({ revision: snapshot.revision, loading: true });
      const request = requestUrl()
        .then(({ url }) => {
          publish({ url, expiresAt: Date.now() + DESKTOP_URL_LIFETIME_MS, revision: snapshot.revision + 1, loading: false });
        })
        .catch((cause: unknown) => {
          publish({ ...snapshot, loading: false, error: cause instanceof Error ? cause.message : `Could not open the ${surface}.` });
        })
        .finally(() => {
          pending = undefined;
        });
      pending = request;
      return request;
    },
  };
}

const desktopSessions = new Map<string, ReturnType<typeof createDesktopSession>>();
const activity = new Map<string, { callbacks: Set<() => Promise<unknown>>; timer: ReturnType<typeof setInterval> }>();

function desktopSession(key: string, surface: SandboxStreamSurface) {
  const existing = desktopSessions.get(key);
  if (existing) return existing;
  const session = createDesktopSession(surface, () => {
    if (desktopSessions.get(key) === session) desktopSessions.delete(key);
  });
  desktopSessions.set(key, session);
  return session;
}

export function subscribeDesktopActivity(key: string, refresh: () => Promise<unknown>): () => void {
  let subscription = activity.get(key);
  if (!subscription) {
    const callbacks = new Set<() => Promise<unknown>>();
    subscription = {
      callbacks,
      timer: setInterval(() => {
        const callback = callbacks.values().next().value;
        if (callback) void callback().catch(() => undefined);
      }, DESKTOP_PREVIEW_HEARTBEAT_MS),
    };
    activity.set(key, subscription);
  }
  subscription.callbacks.add(refresh);
  return () => {
    const current = activity.get(key);
    if (!current) return;
    current.callbacks.delete(refresh);
    if (current.callbacks.size === 0) {
      clearInterval(current.timer);
      activity.delete(key);
    }
  };
}

export function useSandboxDesktop(projectId: string, threadId: string, surface: SandboxStreamSurface = "desktop") {
  const getDesktopPreview = useAction(api.projectActions.getDesktopPreview);
  const refreshDesktopActivity = useAction(api.projectActions.refreshDesktopActivity);
  const key = `${projectId}:${threadId}`;
  const session = useMemo(() => desktopSession(`${key}:${surface}`, surface), [key, surface]);
  const desktop = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const load = useCallback(
    (force = false) => session.request(() => getDesktopPreview({ projectId, threadId, surface }), force),
    [getDesktopPreview, projectId, session, surface, threadId],
  );
  const keepAlive = useCallback(
    () => subscribeDesktopActivity(key, () => refreshDesktopActivity({ projectId, threadId })),
    [key, projectId, refreshDesktopActivity, threadId],
  );
  return { desktop, load, keepAlive };
}
