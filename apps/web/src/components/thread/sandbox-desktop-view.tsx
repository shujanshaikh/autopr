import type { SandboxStreamSurface } from "@autopr/agent/sandbox";
import { cn } from "@autopr/ui/lib/utils";
import { Globe, Monitor } from "lucide-react";
import { useTheme } from "next-themes";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { desktopStreamUrl } from "./sandbox-desktop";

const DESKTOP_WIDTH = 1920;
const DESKTOP_HEIGHT = 1080;
const DESKTOP_ASPECT_RATIO = DESKTOP_WIDTH / DESKTOP_HEIGHT;

function capitalize(value: string) {
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

type SandboxDesktopViewProps = {
  url?: string;
  loading?: boolean;
  error?: string;
  className?: string;
  interactive?: boolean;
  surface?: SandboxStreamSurface;
};

type FrameSize = { width: number; height: number };

function fitFrameSize(availableWidth: number, availableHeight: number) {
  let width = availableWidth;
  let height = width / DESKTOP_ASPECT_RATIO;
  if (height > availableHeight) {
    height = availableHeight;
    width = height * DESKTOP_ASPECT_RATIO;
  }
  return { width: Math.max(1, Math.floor(width)), height: Math.max(1, Math.floor(height)) };
}

function useFrameSize(shellRef: RefObject<HTMLDivElement | null>) {
  const [frameSize, setFrameSize] = useState<FrameSize>();

  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;

    const updateFrameSize = () => {
      const { width: availableWidth, height: availableHeight } = shell.getBoundingClientRect();
      if (availableWidth <= 0 || availableHeight <= 0) return;
      const next = fitFrameSize(availableWidth, availableHeight);
      setFrameSize((current) => (current?.width === next.width && current.height === next.height ? current : next));
    };

    updateFrameSize();
    const resizeObserver = new ResizeObserver(updateFrameSize);
    resizeObserver.observe(shell);
    return () => resizeObserver.disconnect();
  }, [shellRef]);

  return frameSize;
}

function overlayPresentation(surface: SandboxStreamSurface, error: string | undefined, streamUrl: string | undefined, loading: boolean) {
  if (error) return { title: `${capitalize(surface)} connection failed`, detail: error, progress: "0%" };
  if (!streamUrl || loading) return { title: `Starting ${surface}`, detail: `Starting the secure ${surface} session`, progress: "25%" };
  return { title: `Connecting to ${surface}`, detail: `Opening the secure ${surface} stream`, progress: "52%" };
}

function frameStyleFor(frameSize: FrameSize | undefined) {
  return frameSize
    ? { width: `${frameSize.width}px`, height: `${frameSize.height}px` }
    : { width: "100%", aspectRatio: `${DESKTOP_WIDTH} / ${DESKTOP_HEIGHT}` };
}

function SandboxDesktopOverlay({ show, surface, presentation }: { show: boolean; surface: SandboxStreamSurface; presentation: ReturnType<typeof overlayPresentation> }) {
  const SurfaceIcon = surface === "browser" ? Globe : Monitor;
  return (
    <div
      aria-hidden={!show}
      className={cn(
        "pointer-events-none absolute inset-0 flex items-center justify-center bg-background px-6 text-center transition-opacity duration-200 ease-out motion-reduce:transition-none",
        show ? "opacity-100" : "opacity-0",
      )}
    >
      <div className="w-full max-w-[260px]">
        <SurfaceIcon className="mx-auto size-4 text-muted-foreground" aria-hidden="true" />
        <div className="mx-auto mt-5 h-px w-24 overflow-hidden bg-border" aria-hidden="true">
          <div
            className="h-full bg-foreground/70 transition-[width] duration-300 ease-out motion-reduce:transition-none"
            style={{ width: presentation.progress }}
          />
        </div>
        <p className="mt-4 text-sm font-medium text-foreground" role="status" aria-live="polite">
          {presentation.title}
        </p>
        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{presentation.detail}</p>
      </div>
    </div>
  );
}

export function SandboxDesktopView({ url, loading = false, error, className, interactive = true, surface = "desktop" }: SandboxDesktopViewProps) {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const { resolvedTheme } = useTheme();
  const [streamSource, setStreamSource] = useState({ url, theme: resolvedTheme });
  if (streamSource.url !== url) {
    setStreamSource({ url, theme: resolvedTheme });
  }
  const [loadedUrl, setLoadedUrl] = useState<string>();
  const streamUrl = useMemo(
    () => (streamSource.url ? desktopStreamUrl(streamSource.url, streamSource.theme) : undefined),
    [streamSource],
  );

  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage({ type: "theme-change", theme: resolvedTheme === "dark" ? "dark" : "light" }, "*");
  }, [resolvedTheme]);

  const frameSize = useFrameSize(shellRef);

  const showOverlay = Boolean(error) || !streamUrl || loadedUrl !== streamUrl;
  const presentation = overlayPresentation(surface, error, streamUrl, loading);

  return (
    <div
      ref={shellRef}
      className={cn("relative flex h-full w-full items-center justify-center overflow-hidden bg-background", className)}
    >
      <div className="shrink-0 overflow-hidden bg-black" style={frameStyleFor(frameSize)}>
        {streamUrl && !error ? (
          <iframe
            ref={frameRef}
            key={streamUrl}
            src={streamUrl}
            title={interactive ? `Remote ${surface}` : `Live remote ${surface} preview`}
            allow="autoplay; fullscreen; clipboard-read; clipboard-write"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-pointer-lock allow-modals allow-downloads"
            referrerPolicy="no-referrer"
            tabIndex={interactive ? 0 : -1}
            onLoad={() => setLoadedUrl(streamUrl)}
            className={cn("h-full w-full border-0", !interactive && "pointer-events-none select-none")}
          />
        ) : null}
      </div>

      <SandboxDesktopOverlay show={showOverlay} surface={surface} presentation={presentation} />
    </div>
  );
}
