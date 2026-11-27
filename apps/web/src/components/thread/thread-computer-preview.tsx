import { Monitor, RotateCw, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useDaytonaDesktop } from "./daytona-desktop-connection";
import { DaytonaDesktopView } from "./daytona-desktop-view";

type ThreadComputerPreviewProps = {
  projectId: string;
  threadId: string;
  activityKey?: string;
};

export function ThreadComputerPreview({
  projectId,
  threadId,
  activityKey,
}: ThreadComputerPreviewProps) {
  const initialActivityKeyRef = useRef(activityKey);
  const [previewActivityKey, setPreviewActivityKey] = useState<string>();
  const [dismissedActivityKey, setDismissedActivityKey] = useState<string>();
  const { desktop, load: loadDesktop, keepAlive } = useDaytonaDesktop(projectId, threadId);

  const open = Boolean(
    previewActivityKey
    && dismissedActivityKey !== previewActivityKey
  );
  const currentConnection = desktop.connection;
  const websocketUrl = currentConnection?.websocketUrl;
  const { loading, error } = desktop;

  const retryDesktop = useCallback(() => {
    void loadDesktop(true);
  }, [loadDesktop]);

  useEffect(() => {
    if (activityKey && activityKey !== initialActivityKeyRef.current) {
      setPreviewActivityKey(activityKey);
    }
  }, [activityKey]);

  useEffect(() => {
    if (!open || error) {
      return;
    }

    void loadDesktop();
    return keepAlive();
  }, [currentConnection?.revision, error, keepAlive, loadDesktop, open]);

  const closePreview = useCallback(() => {
    if (previewActivityKey) {
      setDismissedActivityKey(previewActivityKey);
    }
  }, [previewActivityKey]);

  if (!open) {
    return null;
  }

  return (
    <aside
      aria-label="Live computer preview"
      className="absolute right-3 top-3 z-30 w-[calc(100%-1.5rem)] max-w-[360px] overflow-hidden rounded-md border border-border/80 bg-black text-foreground shadow-md"
    >
      <div className="relative aspect-video bg-black">
        <button
          type="button"
          aria-label="Close desktop preview"
          onClick={closePreview}
          className="absolute right-1.5 top-1.5 z-10 flex size-7 items-center justify-center rounded-sm border border-white/15 bg-black/70 text-white/80 transition-colors hover:bg-black/90 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>

        {error && !websocketUrl ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background px-5 text-center">
            <Monitor className="size-4 text-muted-foreground" aria-hidden="true" />
            <p className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">{error}</p>
            <button
              type="button"
              onClick={retryDesktop}
              className="inline-flex h-7 items-center gap-1.5 border border-border bg-background px-2.5 font-mono text-[9px] uppercase tracking-[0.14em] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <RotateCw className="size-3" aria-hidden="true" />
              Retry
            </button>
          </div>
        ) : (
          <DaytonaDesktopView
            websocketUrl={websocketUrl}
            websocketUrlExpiresAt={currentConnection?.expiresAt}
            connectionRevision={currentConnection?.revision}
            loading={loading && !websocketUrl}
            interactive={false}
            className="absolute inset-0"
            onReconnectRequired={(reason, failedRevision) => (
              loadDesktop(reason === "stream", true, failedRevision)
            )}
          />
        )}
      </div>
    </aside>
  );
}
