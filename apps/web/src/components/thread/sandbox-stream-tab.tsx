import type { SandboxStreamSurface } from "@autopr/agent/sandbox";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { cn } from "@autopr/ui/lib/utils";
import { Globe, Loader2, Maximize2, Minimize2, Monitor, RotateCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { useSandboxDesktop } from "./sandbox-desktop";
import { SandboxDesktopView } from "./sandbox-desktop-view";
import { SandboxPausedPrompt } from "./sandbox-paused-prompt";
import { useSandboxPresence } from "./use-sandbox-presence";

export type SandboxRuntimeStatus = NonNullable<Doc<"projects">["sandboxRuntimeStatus"]>;

type SandboxStreamTabProps = {
  projectId: string;
  threadId: string;
  surface: SandboxStreamSurface;
  active: boolean;
  agentRunning: boolean;
  runtimeStatus?: SandboxRuntimeStatus;
  statusLoading: boolean;
  statusError?: string;
  onRefreshStatus: () => Promise<void>;
};

const SURFACE_COPY = {
  desktop: { open: "Open desktop", fullscreen: "Desktop preview", icon: Monitor },
  browser: { open: "Open browser", fullscreen: "Browser preview", icon: Globe },
} satisfies Record<SandboxStreamSurface, { open: string; fullscreen: string; icon: typeof Monitor }>;

function runtimeStatusLabel(statusLoading: boolean, runtimeStatus: SandboxRuntimeStatus | undefined) {
  if (statusLoading) return "Checking sandbox…";
  if (runtimeStatus === "stopped") return "Sandbox is stopped";
  if (runtimeStatus === "started") return "Sandbox is awake";
  return "Sandbox status unknown";
}

function StreamToolbar({ loading, fullscreen, onReconnect, onToggleFullscreen }: { loading: boolean; fullscreen: boolean; onReconnect: () => void; onToggleFullscreen: () => void }) {
  return (
    <div className="flex h-10 shrink-0 items-center justify-end gap-2 border-b border-border/45 px-3">
      <button
        type="button"
        onClick={onReconnect}
        disabled={loading}
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground disabled:opacity-50"
      >
        <RotateCw className="size-3" aria-hidden="true" />
        Reconnect
      </button>
      <button
        type="button"
        onClick={onToggleFullscreen}
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
      >
        {fullscreen ? <Minimize2 className="size-3" aria-hidden="true" /> : <Maximize2 className="size-3" aria-hidden="true" />}
        {fullscreen ? "Exit fullscreen" : "Fullscreen"}
      </button>
    </div>
  );
}

type StreamWakePromptProps = {
  statusLoading: boolean;
  runtimeStatus?: SandboxRuntimeStatus;
  loading: boolean;
  openLabel: string;
  onOpen: () => void;
};

function StreamWakePrompt({ statusLoading, runtimeStatus, loading, openLabel, onOpen }: StreamWakePromptProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8">
      <p className="text-[13px] text-muted-foreground">{runtimeStatusLabel(statusLoading, runtimeStatus)}</p>
      <button
        type="button"
        onClick={onOpen}
        disabled={loading || statusLoading}
        className="group inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-[13px] font-medium text-foreground/85 transition-colors hover:bg-foreground/[0.04] hover:text-foreground disabled:cursor-wait disabled:opacity-50"
      >
        {loading ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
        <span>{runtimeStatus === "started" ? openLabel : "Wake the sandbox"}</span>
      </button>
    </div>
  );
}

type StreamViewportProps = {
  url: string;
  revision: number;
  surface: SandboxStreamSurface;
  probing: boolean;
  fullscreen: boolean;
  onExitFullscreen: () => void;
};

function StreamViewport({ url, revision, surface, probing, fullscreen, onExitFullscreen }: StreamViewportProps) {
  const copy = SURFACE_COPY[surface];
  const Icon = copy.icon;
  return (
    <div className={cn("relative flex min-h-0 flex-1 flex-col overflow-hidden bg-black", fullscreen && "fixed inset-0 z-[100]")}>
      {fullscreen ? (
        <div className="flex h-10 shrink-0 items-center justify-between border-b border-white/10 bg-black/85 px-3">
          <div className="flex items-center gap-2 text-xs text-white/65">
            <Icon className="size-3.5" aria-hidden="true" />
            {copy.fullscreen}
          </div>
          <button
            type="button"
            onClick={onExitFullscreen}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-white/5 px-2 text-xs text-white/75 hover:bg-white/10 hover:text-white"
          >
            <Minimize2 className="size-3" aria-hidden="true" />
            Exit fullscreen
          </button>
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">
        <SandboxDesktopView key={revision} url={url} surface={surface} className="absolute inset-0" />
        {probing ? <div className="absolute inset-0 bg-black/1" data-presence-probe="" aria-hidden="true" /> : null}
      </div>
    </div>
  );
}

export function SandboxStreamTab({ projectId, threadId, surface, active, agentRunning, runtimeStatus, statusLoading, statusError, onRefreshStatus }: SandboxStreamTabProps) {
  const [fullscreen, setFullscreen] = useState(false);
  const { desktop: stream, load, ping } = useSandboxDesktop(projectId, threadId, surface);
  const url = stream.url;
  const { paused, probing, resume } = useSandboxPresence({
    connected: active && Boolean(url),
    visible: active,
    agentRunning,
    keepWhileHidden: false,
    ping,
  });
  const error = stream.error ?? (url ? undefined : statusError);

  const openStream = useCallback(() => {
    void load(error !== undefined).then(onRefreshStatus);
  }, [error, load, onRefreshStatus]);

  useEffect(() => {
    if (active && url && !paused) void load();
  }, [active, load, paused, url]);

  if (!active) return null;
  if (url && paused) {
    return <SandboxPausedPrompt onResume={() => {
      resume();
      void load(true);
    }} />;
  }

  return (
    <>
      {url ? (
        <StreamToolbar
          loading={stream.loading}
          fullscreen={fullscreen}
          onReconnect={() => void load(true)}
          onToggleFullscreen={() => setFullscreen((value) => !value)}
        />
      ) : null}

      {error ? (
        <div className="mx-4 mt-4 rounded-lg border border-destructive/30 bg-destructive/[0.05] px-3 py-2 text-xs text-destructive/90" role="alert">
          {error}
        </div>
      ) : null}

      {!url ? (
        <StreamWakePrompt
          statusLoading={statusLoading}
          runtimeStatus={runtimeStatus}
          loading={stream.loading}
          openLabel={SURFACE_COPY[surface].open}
          onOpen={openStream}
        />
      ) : (
        <StreamViewport url={url} revision={stream.revision} surface={surface} probing={probing} fullscreen={fullscreen} onExitFullscreen={() => setFullscreen(false)} />
      )}
    </>
  );
}
