import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@autopr/ui/components/dialog";
import { cn } from "@autopr/ui/lib/utils";
import { Play } from "lucide-react";
import type { ReactNode } from "react";

export function formatFileSize(bytes: number) {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${Math.round(bytes / 1_024)} KB`;
  return `${Math.round(bytes / (1_024 * 1_024))} MB`;
}

function videoFormat(filename: string | undefined, mediaType: string) {
  const extension = filename?.includes(".") ? filename.split(".").pop() : undefined;
  return (extension || mediaType.replace(/^video\//, "")).toUpperCase();
}

export function videoDetail(filename: string | undefined, mediaType: string, size: number | null) {
  const format = videoFormat(filename, mediaType);
  return size === null ? format : `${formatFileSize(size)} · ${format}`;
}

export function VideoAttachmentCard({
  filename,
  url,
  detail,
  className,
  children,
}: {
  filename: string;
  url: string;
  detail: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "group/video relative flex h-14 w-60 max-w-full items-center gap-2.5 rounded-[var(--radius-lg)] border border-border/50 bg-muted/30 py-2 pl-2 pr-3 text-left",
        className,
      )}
    >
      <span className="relative size-10 shrink-0 overflow-hidden rounded-[var(--radius-md)] bg-muted">
        <video aria-hidden className="size-full object-cover" muted playsInline preload="metadata" src={`${url}#t=0.1`} />
        <span className="absolute inset-0 grid place-items-center bg-black/25">
          <Play className="size-3.5 fill-white text-white" aria-hidden />
        </span>
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground">{filename}</span>
        <span className="block truncate text-xs text-muted-foreground">{detail}</span>
      </span>
      {children}
    </div>
  );
}

export function VideoAttachmentPreview({
  filename,
  mediaType,
  url,
  size,
}: {
  filename: string;
  mediaType: string;
  url: string;
  size: number | null;
}) {
  return (
    <Dialog>
      <DialogTrigger
        render={
          <button
            type="button"
            aria-label={`Play ${filename}`}
            className="block rounded-[var(--radius-lg)] transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/40"
          />
        }
      >
        <VideoAttachmentCard filename={filename} url={url} detail={videoDetail(filename, mediaType, size)} />
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100vh-2rem)] max-w-[calc(100vw-2rem)] gap-0 overflow-hidden rounded-[var(--radius-xl)] border-border/60 bg-background p-0 sm:max-w-[calc(100vw-2rem)]" showCloseButton>
        <DialogTitle className="sr-only">{filename}</DialogTitle>
        <div className="bg-black p-2">
          <video autoPlay className="mx-auto max-h-[calc(100vh-3rem)] w-auto max-w-full" controls playsInline src={url} />
        </div>
      </DialogContent>
    </Dialog>
  );
}
