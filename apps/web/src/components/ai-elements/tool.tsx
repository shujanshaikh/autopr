import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@autopr/ui/components/collapsible";
import { cn } from "@autopr/ui/lib/utils";
import { useControllableState } from "@radix-ui/react-use-controllable-state";
import { ChevronRight } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { Fragment, isValidElement, useCallback, useEffect, useState } from "react";
import type { BundledLanguage } from "shiki";

import { collectDemoRecordings, type DemoRecordingMetadata } from "@autopr/shared/agent-contract";
import { formatRecordingDuration, recordingDisplayTitle } from "@autopr/shared/assistant-message-metadata";
import {
  bashCommandFromInput,
  bashHeaderLabel,
  displayToolLabel,
  fileOperationLabel,
  formatPrimitive,
  formatToolSummaryLine,
  isContentDetailsOutput,
  isShallowDisplayable,
  isToolDiffPayload,
  shallowEntries,
  shortDirectory,
  type ToolDiffPayload,
} from "@autopr/shared/tool-parts";

import { computerContentOutputToContentDetails } from "#/lib/chat-messages";
import { fetchJson } from "#/lib/fetch-json";
import { FileTypeIcon, pathParts } from "#/lib/file-type-icon";
import { Predicate } from "effect";
import {
  computerRecordingLabel,
  languageFromPathOrCode,
  PLAIN_TEXT_LANG,
  type ToolPart,
} from "#/lib/tool-parts";
import { CodeBlock } from "./code-block";
import { PierreDiffView, usePierreDiffPreferences } from "./pierre-diff-view";
import { Shimmer } from "./shimmer";

const STREAMING_CODE_PREVIEW_MAX_CHARS = 80_000;

export type ToolProps = ComponentProps<typeof Collapsible>;

export const Tool = ({
  className,
  defaultOpen,
  onOpenChange,
  open: openProp,
  ...props
}: ToolProps) => {
  const [open, setOpen] = useControllableState({
    defaultProp: defaultOpen ?? false,
    prop: openProp,
  });

  const handleOpenChange = useCallback<NonNullable<ToolProps["onOpenChange"]>>(
    (nextOpen, eventDetails) => {
      setOpen(nextOpen);
      onOpenChange?.(nextOpen, eventDetails);
    },
    [onOpenChange, setOpen]
  );

  return (
    <Collapsible
      className={cn(
        "group w-full min-w-0 overflow-hidden text-left font-mono text-[11px] leading-tight text-muted-foreground/70",
        className
      )}
      onOpenChange={handleOpenChange}
      open={open}
      {...props}
    />
  );
};

function isToolStreamingState(state: ToolPart["state"]): boolean {
  return state === "input-streaming" || state === "input-available";
}

function formatReadDetailsMeta(d: Record<string, unknown>): string | null {
  const parts: string[] = [];
  if (typeof d.bytes === "number") {
    parts.push(`${d.bytes} B`);
  }
  if (
    typeof d.lineOffset === "number" &&
    typeof d.linesReturned === "number" &&
    typeof d.totalLines === "number"
  ) {
    const hi = d.lineOffset + d.linesReturned - 1;
    parts.push(`lines ${d.lineOffset}–${hi} of ${d.totalLines}`);
  }
  if (d.truncated === true) {
    parts.push("truncated");
  }
  if (d.isBinary === true) {
    parts.push("binary");
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function formatLsDetailsMeta(d: Record<string, unknown>): string | null {
  const parts: string[] = [];
  if (typeof d.entries === "number") {
    parts.push(`${d.entries} entries`);
  }
  if (d.truncated === true) {
    parts.push("truncated");
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function formatDetailsMetaLine(slug: string, details: Record<string, unknown>): string | null {
  if (slug === "read") {
    return formatReadDetailsMeta(details);
  }
  if (slug === "ls") {
    return formatLsDetailsMeta(details);
  }
  if (typeof details.path === "string") {
    return details.path;
  }
  return null;
}

function ToolDiffPartialNotice() {
  return (
    <div className="border border-border/60 bg-muted/20 px-3 py-1.5">
      <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground">
        Partial diff — shows only the changed chunk of a large file
      </p>
    </div>
  );
}

function ToolDiffView({
  diff,
  pathLine,
  onAddLineContext,
}: {
  diff: ToolDiffPayload;
  pathLine?: string;
  onAddLineContext?: (range: import("@pierre/diffs").SelectedLineRange) => void;
}) {
  const { diffStyle, lineDiffType } = usePierreDiffPreferences();

  if (diff.patchOmitted) {
    return (
      <div className="border border-border/60 bg-muted/20 px-4 py-5 text-center">
        <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-muted-foreground">Diff omitted</p>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          This change was too large to keep inline. The file operation still completed.
        </p>
      </div>
    );
  }

  if (typeof diff.patch !== "string" || diff.patch.length === 0) {
    if (typeof diff.newContent !== "string") {
      return (
        <div className="border border-border/60 bg-muted/20 px-4 py-5 text-center">
          <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-muted-foreground">Diff unavailable</p>
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
            The file changed, but no renderable diff payload was stored.
          </p>
        </div>
      );
    }

    return (
      <div className="space-y-1.5">
        {diff.truncated ? <ToolDiffPartialNotice /> : null}
        <PierreDiffView
          fileName={pathLine ?? diff.fileName}
          oldContent={diff.oldContent}
          newContent={diff.newContent}
          diffStyle={diffStyle}
          lineDiffType={lineDiffType}
          onAddLineContext={onAddLineContext}
        />
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {diff.truncated ? <ToolDiffPartialNotice /> : null}
      <div className="overflow-hidden">
        <PierreDiffView
          patch={diff.patch}
          fileName={pathLine ?? diff.fileName}
          oldContent={diff.oldContent}
          newContent={diff.newContent}
          diffStyle={diffStyle}
          lineDiffType={lineDiffType}
          onAddLineContext={onAddLineContext}
        />
      </div>
    </div>
  );
}

const RECORDING_PREPARE_RETRY_LIMIT = 18;
const RECORDING_PREPARE_RETRY_MIN_MS = 1_500;
const RECORDING_PREPARE_RETRY_MAX_MS = 7_000;

function appendSearchParams(url: string, params: Record<string, string>) {
  const hashIndex = url.indexOf("#");
  const baseUrl = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : url.slice(hashIndex);
  const separator = baseUrl.includes("?") ? "&" : "?";

  return `${baseUrl}${separator}${new URLSearchParams(params).toString()}${hash}`;
}

function recordingPrepareDelay(attempt: number) {
  return Math.min(
    RECORDING_PREPARE_RETRY_MIN_MS + attempt * 1_000,
    RECORDING_PREPARE_RETRY_MAX_MS,
  );
}

function cleanRecordingText(value: string | undefined): string | undefined {
  const text = value?.replace(/\s+/g, " ").trim();
  return text ? text : undefined;
}

function recordingMetaLine(recording: DemoRecordingMetadata) {
  const details: string[] = [];

  if (typeof recording.durationSeconds === "number") {
    details.push(formatRecordingDuration(recording.durationSeconds));
  }

  if (recording.status && recording.status !== "completed") {
    details.push(recording.status);
  }

  return details.length > 0 ? details.join(" - ") : null;
}

function recordingPlaybackUrl(recording: DemoRecordingMetadata, recordingPlaybackBasePath?: string) {
  const explicitUrl = cleanRecordingText(recording.url);
  if (explicitUrl) {
    return explicitUrl;
  }

  const recordingId = cleanRecordingText(recording.id);
  if (!recordingId || !recordingPlaybackBasePath) {
    return undefined;
  }

  return appendSearchParams(recordingPlaybackBasePath, {
    recordingId,
  });
}

function DemoRecordingCard({
  recording,
  recordingPlaybackBasePath,
}: {
  recording: DemoRecordingMetadata;
  recordingPlaybackBasePath?: string;
}) {
  const [prepareAttempt, setPrepareAttempt] = useState(0);
  const [playbackUrl, setPlaybackUrl] = useState<string | null>(null);
  const [prepareFailed, setPrepareFailed] = useState(false);
  const title = recordingDisplayTitle(recording);
  const metaLine = recordingMetaLine(recording);
  const previewEndpoint = recordingPlaybackUrl(recording, recordingPlaybackBasePath);

  useEffect(() => {
    if (!previewEndpoint) {
      return;
    }

    const controller = new AbortController();
    const waitForRetry = (delay: number) => new Promise<void>((resolve) => {
      const settle = () => {
        clearTimeout(retryTimeout);
        controller.signal.removeEventListener("abort", settle);
        resolve();
      };
      const retryTimeout = setTimeout(settle, delay);
      controller.signal.addEventListener("abort", settle);
    });

    const prepareRecording = async () => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          const data = await fetchJson<{ url?: unknown }>(
            appendSearchParams(previewEndpoint, { prepare: "1" }),
            { cache: "no-store", credentials: "same-origin", signal: controller.signal },
          );
          const nextPlaybackUrl = typeof data.url === "string" ? data.url.trim() : "";
          if (!nextPlaybackUrl) {
            throw new Error("Recording is still preparing.");
          }
          if (controller.signal.aborted) return;
          setPlaybackUrl(nextPlaybackUrl);
          return;
        } catch {
          if (controller.signal.aborted) return;
          if (attempt >= RECORDING_PREPARE_RETRY_LIMIT) {
            setPrepareFailed(true);
            return;
          }
          await waitForRetry(recordingPrepareDelay(attempt));
          if (controller.signal.aborted) return;
        }
      }
    };

    void prepareRecording();

    return () => controller.abort();
  }, [prepareAttempt, previewEndpoint]);

  const retryVideoLoad = useCallback(() => {
    setPlaybackUrl(null);
    setPrepareFailed(false);
    setPrepareAttempt((current) => current + 1);
  }, []);

  return (
    <article className="overflow-hidden rounded-md border border-border/60 bg-background">
      {previewEndpoint ? (
        <div className="relative aspect-video w-full overflow-hidden bg-black">
          {playbackUrl ? (
            <video
              key={playbackUrl}
              aria-label={title}
              className="size-full bg-black object-contain"
              controls
              controlsList="nodownload"
              onError={retryVideoLoad}
              playsInline
              preload="auto"
              src={playbackUrl}
            />
          ) : null}
          <div className="pointer-events-none absolute left-3 right-3 top-3 z-10">
            <h4 className="w-fit max-w-full truncate rounded bg-black/55 px-2 py-1 text-[12px] font-medium leading-none text-white/90 backdrop-blur-sm">
              {title}
            </h4>
          </div>
          {!playbackUrl ? (
            <span className="sr-only">Preparing recording preview.</span>
          ) : null}
          {prepareFailed ? (
            <button
              type="button"
              className="absolute bottom-3 right-3 z-10 rounded bg-black/55 px-2 py-1 font-sans text-[11px] leading-none text-white/75 backdrop-blur-sm transition-colors hover:bg-black/70 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70"
              onClick={retryVideoLoad}
            >
              Retry preview
            </button>
          ) : null}
        </div>
      ) : (
        <div className="px-3 py-2 font-sans text-[12px] leading-relaxed text-muted-foreground">
          Recording metadata is available, but no playback URL was attached.
        </div>
      )}
      {metaLine ? (
        <p className="border-t border-border/50 px-3 py-2 font-sans text-[12px] leading-none text-muted-foreground/80">
          {metaLine}
        </p>
      ) : null}
    </article>
  );
}

function ContentDetailsBody({
  slug,
  content,
  details,
}: {
  slug: string;
  content: string;
  details: Record<string, unknown>;
  recordingPlaybackBasePath?: string;
}) {
  const meta = formatDetailsMetaLine(slug, details);
  const pathLine =
    typeof details.path === "string" ? (details.path as string) : undefined;
  const diffPayload =
    (slug === "write" || slug === "edit") && isToolDiffPayload(details.diff)
      ? details.diff
      : null;
  const showMeta = !diffPayload;

  if (slug === "computer") {
    return null;
  }

  if (slug === "bash") {
    return content.trim().length > 0 ? (
      <div className="max-h-[min(40vh,320px)] overflow-auto">
        <CodeBlock
          className="rounded-none border-0 bg-transparent text-muted-foreground [&_pre]:!bg-transparent [&_pre]:!p-0 [&_pre]:!text-inherit [&_code]:!text-[12px] [&_code]:!leading-relaxed dark:[&_pre]:!bg-transparent dark:[&_pre]:!text-inherit"
          code={content}
          language={PLAIN_TEXT_LANG}
        />
      </div>
    ) : (
      <div className="font-sans text-[12px] leading-relaxed text-muted-foreground/60">No output</div>
    );
  }

  return (
    <div className="space-y-1.5">
      {showMeta && pathLine ? (
        <p className="break-all text-[10px] leading-snug text-muted-foreground/80">{pathLine}</p>
      ) : null}
      {showMeta && meta && (!pathLine || meta !== pathLine) ? (
        <p className="text-[10px] leading-snug text-muted-foreground/80">{meta}</p>
      ) : null}
      {diffPayload ? (
        <ToolDiffView diff={diffPayload} pathLine={pathLine} />
      ) : (
        <div className="max-h-[min(55vh,520px)] overflow-auto border border-border/50">
          <CodeBlock code={content} language={PLAIN_TEXT_LANG} />
        </div>
      )}
    </div>
  );
}

export type ToolRecordingOutputProps = ComponentProps<"div"> & {
  output: ToolPart["output"];
  recordingPlaybackBasePath?: string;
};

export const ToolRecordingOutput = ({
  className,
  output,
  recordingPlaybackBasePath,
  ...props
}: ToolRecordingOutputProps) => {
  const computerContentDetails = computerContentOutputToContentDetails(output);
  const details = computerContentDetails?.details;

  if (!details) {
    return null;
  }

  const demoRecordings = collectDemoRecordings(details);

  if (demoRecordings.length === 0) {
    return null;
  }

  return (
    <section className={cn("mt-1.5 space-y-1.5 font-sans", className)} {...props}>
      <h3 className="text-[13px] font-medium leading-tight text-muted-foreground">
        Walkthrough
      </h3>
      {demoRecordings.map((recording) => (
        <DemoRecordingCard
          key={`${recording.id}:${recordingPlaybackUrl(recording, recordingPlaybackBasePath) ?? ""}`}
          recording={recording}
          recordingPlaybackBasePath={recordingPlaybackBasePath}
        />
      ))}
    </section>
  );
};

const statusLabel: Record<ToolPart["state"], string> = {
  "approval-requested": "awaiting approval",
  "approval-responded": "approved",
  "input-available": "running",
  "input-streaming": "preparing",
  "output-available": "done",
  "output-denied": "denied",
  "output-error": "error",
};

function ToolStatusText({ state }: { state: ToolPart["state"] }) {
  if (state === "output-available" || isToolStreamingState(state)) {
    return null;
  }
  const label = statusLabel[state];
  const warn = state === "approval-requested" || state === "output-denied";
  const bad = state === "output-error";

  return (
    <span
      className={cn(
        "shrink-0 text-[10px] text-muted-foreground/80",
        warn && "text-[color:var(--cohere-coral)]",
        bad && "text-destructive"
      )}
    >
      {label}
    </span>
  );
}

export type ToolHeaderProps = {
  slug: string;
  state: ToolPart["state"];
  className?: string;
  input?: unknown;
  output?: unknown;
};

function toolHeaderLabel(slug: string, input: unknown, output: unknown, state: ToolPart["state"]) {
  if (slug === "computer") return computerRecordingLabel(input, output, state);
  return slug === "bash" ? bashHeaderLabel(input) : displayToolLabel(slug);
}

function toolHeaderSummary(slug: string, input: unknown) {
  return slug === "bash" || slug === "edit" || slug === "write"
    ? ""
    : formatToolSummaryLine(slug, input);
}

function fileActionToneClassName(failed: boolean, streaming: boolean) {
  if (failed) return "text-destructive";
  return streaming ? "text-muted-foreground/70" : "text-muted-foreground/65";
}

function showsFileApprovalStatus(state: ToolPart["state"]) {
  return state === "approval-requested" ||
    state === "approval-responded" ||
    state === "output-denied";
}

type ToolHeaderVariantProps = Omit<ToolHeaderProps, "input" | "output"> & { streaming: boolean };

function BashToolHeader({
  className,
  slug,
  state,
  label,
  streaming,
  ...props
}: ToolHeaderVariantProps & { label: string }) {
  return (
    <CollapsibleTrigger
      className={cn(
        "flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left outline-none",
        "font-sans text-[13px] font-medium tracking-tight text-foreground/80",
        "transition-colors hover:text-foreground",
        "focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
        "group-data-open:border-b group-data-open:border-border/60",
        className
      )}
      {...props}
    >
      <ChevronRight
        className="size-3.5 shrink-0 text-muted-foreground/60 transition-transform duration-200 group-data-open:rotate-90 motion-reduce:transition-none"
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1 overflow-hidden text-left">
        {streaming ? (
          <Shimmer
            as="span"
            className="block max-w-full truncate align-baseline"
            duration={2}
            spread={2}
          >
            {label}
          </Shimmer>
        ) : (
          <span className="block truncate">{label}</span>
        )}
      </span>
      <ToolStatusText state={state} />
      <span className="sr-only">
        {slug}, {statusLabel[state]}. Toggle for arguments and result.
      </span>
    </CollapsibleTrigger>
  );
}

function FileToolHeaderName({
  name,
  displayDir,
  streaming,
}: {
  name: string;
  displayDir: string;
  streaming: boolean;
}) {
  return (
    <span className="min-w-0 flex-1 overflow-hidden">
      {streaming ? (
        <Shimmer
          as="span"
          className="flex min-w-0 items-baseline gap-1.5"
          duration={2}
          spread={2}
        >
          <span className="shrink-0 font-mono text-[12px] font-medium tracking-tight text-foreground/90">
            {name}
          </span>
          {displayDir ? (
            <span className="truncate font-mono text-[10px] text-muted-foreground/50">
              {displayDir}
            </span>
          ) : null}
        </Shimmer>
      ) : (
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className="shrink-0 font-mono text-[12px] font-medium tracking-tight text-foreground/90">
            {name}
          </span>
          {displayDir ? (
            <span className="truncate font-mono text-[10px] text-muted-foreground/50">
              {displayDir}
            </span>
          ) : null}
        </span>
      )}
    </span>
  );
}

function FileToolHeader({
  className,
  slug,
  state,
  input,
  streaming,
  ...props
}: Omit<ToolHeaderVariantProps, "slug"> & { slug: "edit" | "write"; input: unknown }) {
  const filePath = pathFromToolInput(input) ?? "";
  const { name, dir } = pathParts(filePath || "file");
  const displayDir = shortDirectory(dir);
  const action = fileOperationLabel(slug, isToolStreamingState(state), state === "output-error");
  const failed = state === "output-error";

  return (
    <CollapsibleTrigger
      className={cn(
        "flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left outline-none",
        "transition-colors hover:bg-muted/15",
        "focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
        "group-data-open:border-b group-data-open:border-border/60",
        className
      )}
      {...props}
    >
      <ChevronRight
        className="size-3.5 shrink-0 text-muted-foreground/60 transition-transform duration-200 group-data-open:rotate-90 motion-reduce:transition-none"
        aria-hidden="true"
      />
      {filePath ? (
        <FileTypeIcon file={filePath} className="size-3.5 shrink-0 opacity-80" />
      ) : null}
      <FileToolHeaderName name={name} displayDir={displayDir} streaming={streaming} />
      <span
        className={cn(
          "shrink-0 font-sans text-[11px] font-medium tracking-tight",
          fileActionToneClassName(failed, streaming),
        )}
      >
        {streaming ? (
          <Shimmer as="span" duration={2} spread={2}>
            {action}
          </Shimmer>
        ) : (
          action
        )}
      </span>
      {showsFileApprovalStatus(state) ? <ToolStatusText state={state} /> : null}
      <span className="sr-only">
        {action} {filePath || slug}, {statusLabel[state]}. Toggle for arguments and result.
      </span>
    </CollapsibleTrigger>
  );
}

function ToolHeaderLine({
  label,
  summary,
  recordingHeader,
}: {
  label: string;
  summary: string;
  recordingHeader: boolean;
}) {
  return (
    <span className={cn(
      "flex min-w-0 gap-1.5",
      recordingHeader ? "items-center font-sans" : "items-baseline"
    )}>
      {recordingHeader ? (
        <span
          className="size-1.5 shrink-0 rounded-full bg-destructive/75"
          aria-hidden="true"
        />
      ) : null}
      <span className={cn(
        "shrink-0 font-medium text-muted-foreground",
        recordingHeader && "text-[12px] text-foreground/75"
      )}>
        {label}
      </span>
      {summary ? (
        <span className="min-w-0 flex-1 truncate font-normal text-muted-foreground/70">{summary}</span>
      ) : null}
    </span>
  );
}

function GenericToolHeader({
  className,
  slug,
  state,
  label,
  summary,
  streaming,
  ...props
}: ToolHeaderVariantProps & { label: string; summary: string }) {
  const recordingHeader = slug === "computer";
  const lineText = [label, summary].filter(Boolean).join(" ");

  return (
    <CollapsibleTrigger
      className={cn(
        "flex w-full cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring",
        recordingHeader
          ? "border-l border-destructive/35 bg-muted/15 px-3 py-2 transition-colors hover:bg-muted/25"
          : "py-0.5",
        className
      )}
      {...props}
    >
      <span className="min-w-0 flex-1 overflow-hidden text-left">
        {streaming ? (
          <Shimmer
            as="span"
            className={cn(
              "block max-w-full truncate align-baseline text-[11px]",
              recordingHeader && "font-sans text-[12px]"
            )}
            duration={2}
            spread={2}
          >
            {lineText || label}
          </Shimmer>
        ) : (
          <ToolHeaderLine label={label} summary={summary} recordingHeader={recordingHeader} />
        )}
      </span>
      <ToolStatusText state={state} />
      <span className="sr-only">
        {slug}, {statusLabel[state]}. Toggle for arguments and result.
      </span>
    </CollapsibleTrigger>
  );
}

export const ToolHeader = ({
  className,
  slug,
  state,
  input,
  output,
  ...props
}: ToolHeaderProps) => {
  const streaming = isToolStreamingState(state);

  if (slug === "bash") {
    return (
      <BashToolHeader
        className={className}
        slug={slug}
        state={state}
        label={toolHeaderLabel(slug, input, output, state)}
        streaming={streaming}
        {...props}
      />
    );
  }

  if (slug === "edit" || slug === "write") {
    return (
      <FileToolHeader
        className={className}
        slug={slug}
        state={state}
        input={input}
        streaming={streaming}
        {...props}
      />
    );
  }

  return (
    <GenericToolHeader
      className={className}
      slug={slug}
      state={state}
      label={toolHeaderLabel(slug, input, output, state)}
      summary={toolHeaderSummary(slug, input)}
      streaming={streaming}
      {...props}
    />
  );
};

export type ToolContentProps = ComponentProps<typeof CollapsibleContent>;

export const ToolContent = ({ className, ...props }: ToolContentProps) => (
  <CollapsibleContent
    className={cn(
      "mt-1 pt-1.5 text-[11px] text-muted-foreground/70 outline-none",
      "data-closed:animate-out data-closed:fade-out-0 data-closed:slide-out-to-top-1",
      "data-open:animate-in data-open:slide-in-from-top-1",
      "group-data-[tool=bash]:m-0 group-data-[tool=bash]:space-y-0 group-data-[tool=bash]:p-0",
      "group-data-[tool=edit]:m-0 group-data-[tool=edit]:p-0 group-data-[tool=edit]:pt-0",
      "group-data-[tool=write]:m-0 group-data-[tool=write]:p-0 group-data-[tool=write]:pt-0",
      "motion-reduce:animate-none",
      className
    )}
    {...props}
  />
);

function trimStreamingPreviewIndent(code: string) {
  const lines = code.replace(/\r\n/g, "\n").split("\n");

  while (lines[0]?.trim() === "") {
    lines.shift();
  }
  while (lines.at(-1)?.trim() === "") {
    lines.pop();
  }

  const indentedLines = lines.filter((line) => line.trim().length > 0);
  if (indentedLines.length === 0) {
    return "";
  }

  const commonIndent = Math.min(
    ...indentedLines.map((line) => line.match(/^[ \t]*/)?.[0].length ?? 0)
  );

  if (commonIndent === 0) {
    return lines.join("\n");
  }

  return lines
    .map((line) => (line.trim().length > 0 ? line.slice(commonIndent) : ""))
    .join("\n");
}

function streamingPreviewCode(code: string) {
  const trimmedCode = trimStreamingPreviewIndent(code);
  return {
    code: trimmedCode.slice(0, STREAMING_CODE_PREVIEW_MAX_CHARS),
    truncated: trimmedCode.length > STREAMING_CODE_PREVIEW_MAX_CHARS,
  };
}

function StreamingCodePreview({
  className,
  code,
  language,
  path,
  title,
}: {
  className?: string;
  code: string;
  language: BundledLanguage;
  path?: string;
  title: string;
}) {
  const preview = streamingPreviewCode(code);

  return (
    <section
      className={cn(
        "overflow-hidden border border-border/60 bg-card text-foreground",
        className
      )}
    >
      <div className="flex min-w-0 items-baseline gap-2 border-b border-border/50 bg-muted/20 px-2.5 py-1.5 font-sans">
        <h4 className="shrink-0 text-[11px] font-medium leading-none text-muted-foreground">
          {title}
        </h4>
        {path ? (
          <span className="min-w-0 flex-1 truncate font-mono text-[10px] leading-none text-muted-foreground/65">
            {path}
          </span>
        ) : null}
      </div>
      <div className="max-h-[min(55vh,520px)] overflow-auto">
        <CodeBlock
          className="rounded-none border-0 bg-transparent text-foreground"
          code={preview.code}
          codeClassName="text-[12px] leading-[19px]"
          colorPalette="diff"
          language={language}
          preClassName="bg-transparent p-2 text-[12px] leading-[19px] text-foreground/90"
          useShikiBackground={false}
        />
      </div>
      {preview.truncated ? (
        <p className="border-t border-border/50 bg-muted/10 px-2.5 py-1.5 font-sans text-[11px] leading-snug text-muted-foreground/70">
          Streaming preview truncated.
        </p>
      ) : null}
    </section>
  );
}

function writeContentFromInput(input: unknown): string | null {
  if (!Predicate.isObject(input) || typeof input.content !== "string") {
    return null;
  }

  return input.content;
}

function pathFromToolInput(input: unknown): string | undefined {
  if (!Predicate.isObject(input) || typeof input.path !== "string") {
    return undefined;
  }

  return input.path;
}

function editPreviewsFromInput(input: unknown) {
  if (!Predicate.isObject(input) || !Array.isArray(input.edits)) {
    return [];
  }

  return input.edits.flatMap((edit, index) => {
    if (!Predicate.isObject(edit)) {
      return [];
    }

    if (typeof edit.newText === "string") {
      return [
        {
          code: edit.newText,
          index,
          title: `Replacement ${index + 1}`,
        },
      ];
    }

    return [];
  });
}

export type ToolInputProps = ComponentProps<"div"> & {
  input: ToolPart["input"];
  state: ToolPart["state"];
  slug: string;
};

type ToolInputBodyProps = Omit<ToolInputProps, "state" | "slug">;

function WriteToolInputPreview({ className, input, ...props }: ToolInputBodyProps) {
  const path = pathFromToolInput(input);
  const content = writeContentFromInput(input);

  return content !== null ? (
    <div className={className} {...props}>
      <StreamingCodePreview
        code={content}
        language={languageFromPathOrCode(path, content)}
        path={path}
        title="Writing"
      />
    </div>
  ) : null;
}

function EditToolInputPreview({ className, input, ...props }: ToolInputBodyProps) {
  const path = pathFromToolInput(input);
  const editPreviews = editPreviewsFromInput(input);

  return editPreviews.length > 0 ? (
    <div className={cn("space-y-3", className)} {...props}>
      {editPreviews.map((preview) => (
        <StreamingCodePreview
          key={preview.index}
          code={preview.code}
          language={languageFromPathOrCode(path, preview.code)}
          path={path}
          title={preview.title}
        />
      ))}
    </div>
  ) : null;
}

function BashToolInput({ className, input, ...props }: ToolInputBodyProps) {
  const command = bashCommandFromInput(input);

  if (!command) {
    return null;
  }

  return (
    <div className={cn("px-3.5 pt-3", className)} {...props}>
      <div className="flex min-w-0 items-start gap-2 font-mono text-[12px] leading-relaxed text-muted-foreground">
        <span className="shrink-0 select-none text-muted-foreground/55">$</span>
        <code className="min-w-0 flex-1 whitespace-pre-wrap break-words bg-transparent p-0 text-[inherit] leading-[inherit]">
          {command}
        </code>
      </div>
    </div>
  );
}

function GenericToolInput({ className, input, ...props }: ToolInputBodyProps) {
  const asRecord = Predicate.isObject(input) ? input : null;
  const useKv = asRecord && isShallowDisplayable(asRecord);

  return (
    <div className={cn("space-y-0.5", className)} {...props}>
      {useKv ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-[11px] leading-snug">
          {shallowEntries(asRecord).map(([k, v]) => (
            <Fragment key={k}>
              <dt className="text-muted-foreground/70">{k}</dt>
              <dd className="truncate text-foreground/90">{formatPrimitive(v)}</dd>
            </Fragment>
          ))}
        </dl>
      ) : (
        <div className="[&_pre]:bg-transparent">
          <CodeBlock code={JSON.stringify(input, null, 2)} language="json" />
        </div>
      )}
    </div>
  );
}

export const ToolInput = ({
  className,
  input,
  state,
  slug,
  ...props
}: ToolInputProps) => {
  if ((slug === "write" || slug === "edit") && state !== "output-available") {
    return slug === "write"
      ? <WriteToolInputPreview className={className} input={input} {...props} />
      : <EditToolInputPreview className={className} input={input} {...props} />;
  }

  if (slug === "write" || slug === "edit" || slug === "computer") {
    return null;
  }

  if (slug === "bash") {
    return <BashToolInput className={className} input={input} {...props} />;
  }

  return <GenericToolInput className={className} input={input} {...props} />;
};

export type ToolOutputProps = ComponentProps<"div"> & {
  output: ToolPart["output"];
  errorText: ToolPart["errorText"];
  slug: string;
  recordingPlaybackBasePath?: string;
};

function toolOutputToneClassName(slug: string, errorText: ToolPart["errorText"]) {
  if (errorText) return "text-destructive";
  return slug === "bash" ? "text-muted-foreground" : "text-foreground/80";
}

function ToolOutputBody({
  output,
  errorText,
  slug,
  computerContentDetails,
  recordingPlaybackBasePath,
}: Pick<ToolOutputProps, "output" | "errorText" | "slug" | "recordingPlaybackBasePath"> & {
  computerContentDetails: ReturnType<typeof computerContentOutputToContentDetails> | null;
}) {
  if (errorText) {
    return (
      <div className="max-h-[min(40vh,320px)] overflow-auto whitespace-pre-wrap break-words py-0.5 text-[12px] leading-relaxed text-destructive">
        {errorText}
      </div>
    );
  }
  if (slug === "bash" && !output) {
    return <div className="font-sans text-[12px] leading-relaxed text-muted-foreground/60">No output</div>;
  }
  if (computerContentDetails) {
    return (
      <ContentDetailsBody
        slug={slug}
        content={computerContentDetails.content}
        details={computerContentDetails.details}
        recordingPlaybackBasePath={recordingPlaybackBasePath}
      />
    );
  }
  if (isContentDetailsOutput(output)) {
    return (
      <ContentDetailsBody
        slug={slug}
        content={output.content}
        details={output.details}
        recordingPlaybackBasePath={recordingPlaybackBasePath}
      />
    );
  }
  if (typeof output === "object" && !isValidElement(output)) {
    return (
      <div className="[&_pre]:rounded-none [&_pre]:border-0 [&_pre]:bg-transparent">
        <CodeBlock code={JSON.stringify(output, null, 2)} language="json" />
      </div>
    );
  }
  if (typeof output === "string") {
    return (
      <div className="[&_pre]:rounded-none [&_pre]:border-0 [&_pre]:bg-transparent">
        <CodeBlock
          className={cn(
            slug === "bash" &&
              "rounded-none border-0 bg-transparent text-muted-foreground [&_pre]:!bg-transparent [&_pre]:!p-0 [&_pre]:!text-inherit [&_code]:!text-[12px] [&_code]:!leading-relaxed dark:[&_pre]:!bg-transparent dark:[&_pre]:!text-inherit"
          )}
          code={output}
          language={slug === "bash" ? PLAIN_TEXT_LANG : "json"}
        />
      </div>
    );
  }
  return <div>{output as ReactNode}</div>;
}

export const ToolOutput = ({
  className,
  output,
  errorText,
  slug,
  recordingPlaybackBasePath,
  ...props
}: ToolOutputProps) => {
  if (!(output || errorText) && slug !== "bash") {
    return null;
  }

  const computerContentDetails = slug === "computer" ? computerContentOutputToContentDetails(output) : null;

  if (!errorText && computerContentDetails) {
    return null;
  }

  return (
    <div
      className={cn(
        "mt-1.5 space-y-0.5 pt-1",
        slug === "bash" && "m-0 px-3.5 pb-3 pt-2.5",
        (slug === "edit" || slug === "write") && "m-0 p-0",
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          "overflow-x-auto [&_table]:w-full",
          slug === "bash" ? "text-[12px]" : "text-[13px]",
          toolOutputToneClassName(slug, errorText),
        )}
      >
        <ToolOutputBody
          output={output}
          errorText={errorText}
          slug={slug}
          computerContentDetails={computerContentDetails}
          recordingPlaybackBasePath={recordingPlaybackBasePath}
        />
      </div>
    </div>
  );
};

export type ExploreToolRowProps = {
  slug: string;
  input?: unknown;
  state: ToolPart["state"];
};

export const ExploreToolRow = ({ slug, input, state }: ExploreToolRowProps) => {
  const label = displayToolLabel(slug);
  const summary = formatToolSummaryLine(slug, input);
  const streaming = isToolStreamingState(state);

  return (
    <div className="flex items-center gap-2 py-0.5 font-mono text-[11px] leading-tight text-muted-foreground/60">
      {streaming ? (
        <Shimmer as="span" className="block max-w-full truncate align-baseline" duration={2} spread={2}>
          {[label, summary].filter(Boolean).join(" ")}
        </Shimmer>
      ) : (
        <span className="flex min-w-0 items-baseline gap-1.5 truncate">
          <span className="shrink-0 font-medium text-muted-foreground/80">{label}</span>
          {summary ? (
            <span className="min-w-0 flex-1 truncate font-normal text-muted-foreground/50">{summary}</span>
          ) : null}
        </span>
      )}
      <ToolStatusText state={state} />
    </div>
  );
};
