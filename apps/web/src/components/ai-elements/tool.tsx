import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@autopr/ui/components/collapsible";
import { cn } from "@autopr/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { useConvex } from "convex/react";
import { Bot, File, MessageSquare, Pencil, Plus, Terminal, Users, Wrench, X, type LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { Fragment, isValidElement, useEffect, useRef, useState } from "react";
import type { BundledLanguage } from "shiki";

import { api } from "@autopr/backend/convex/_generated/api";
import {
  deferredToolContent,
  DeferredToolContentPendingError,
  deferredToolRetry,
  deferredToolRetryDelay,
  loadToolContentArgs,
  type DeferredToolContent,
} from "@autopr/shared/deferred-tool-content";
import { fileToolInput, type FileToolInput } from "@autopr/shared/machine-tool-parts";
import {
  commandFromInput,
  displayToolLabel,
  fileOperationLabel,
  formatPrimitive,
  formatToolSummaryLine,
  isContentDetailsOutput,
  isShallowDisplayable,
  isToolDiffPayload,
  shallowEntries,
  type ToolDiffPayload,
  toolKind,
} from "@autopr/shared/tool-parts";

import { FileTypeIcon, pathParts } from "#/lib/file-type-icon";
import { Predicate } from "effect";
import {
  languageFromPathOrCode,
  PLAIN_TEXT_LANG,
  type ToolPart,
} from "#/lib/tool-parts";
import { CodeBlock } from "./code-block";
import { PierreDiffView, usePierreDiffPreferences } from "./pierre-diff-view";
import { Shimmer } from "./shimmer";

const STREAMING_CODE_PREVIEW_MAX_CHARS = 80_000;

export type ToolProps = Omit<ComponentProps<typeof Collapsible>, "open" | "onOpenChange">;

export const Tool = ({
  className,
  defaultOpen = false,
  ...props
}: ToolProps) => {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <Collapsible
      className={cn("group w-full min-w-0 text-left", className)}
      onOpenChange={setOpen}
      open={open}
      {...props}
    />
  );
};

function isToolStreamingState(state: ToolPart["state"]): boolean {
  return state === "input-streaming" || state === "input-available";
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
}: {
  diff: ToolDiffPayload;
  pathLine?: string;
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
        />
      </div>
    </div>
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
}) {
  const path = typeof details.path === "string" ? details.path : undefined;

  if (toolKind(slug) === "command") {
    return <CommandOutputText output={content} />;
  }

  if (isToolDiffPayload(details.diff)) {
    return <ToolDiffView diff={details.diff} pathLine={path} />;
  }

  return (
    <div className="max-h-[min(55vh,520px)] overflow-auto">
      <CodeBlock code={content} language={PLAIN_TEXT_LANG} />
    </div>
  );
}

function DeferredContentDetailsBody({
  slug,
  details,
  deferred,
  live = false,
}: {
  slug: string;
  details: Record<string, unknown>;
  deferred: DeferredToolContent;
  live?: boolean;
}) {
  const convex = useConvex();
  const { threadId, messageId, piece, toolCallId } = deferred;
  const query = useQuery({
    queryKey: ["tool-content", threadId, messageId, toolCallId],
    queryFn: async () => {
      const content = await convex.action(api.messages.loadToolContent, loadToolContentArgs(deferred));
      if (content === null) {
        if (piece === undefined) throw new DeferredToolContentPendingError();
        throw new Error("This output is no longer available.");
      }
      return content;
    },
    staleTime: Infinity,
    retry: (failureCount, error) => deferredToolRetry(failureCount, error, live),
    retryDelay: deferredToolRetryDelay,
  });

  const { error, refetch } = query;
  const wasLive = useRef(live);
  useEffect(() => {
    const finished = wasLive.current && !live;
    wasLive.current = live;
    if (finished && error instanceof DeferredToolContentPendingError) {
      void refetch();
    }
  }, [error, live, refetch]);

  if (query.data !== undefined) return <ContentDetailsBody slug={slug} content={query.data} details={details} />;
  if (error) {
    return (
      <div role="alert" className="font-sans text-[12px] leading-relaxed text-muted-foreground">
        {live && error instanceof DeferredToolContentPendingError ? error.message : "Could not load this output."}{" "}
        <button type="button" onClick={() => void refetch()} className="text-foreground underline underline-offset-4">
          Try again
        </button>
      </div>
    );
  }
  return (
    <Shimmer as="div" className="font-sans text-[12px] leading-relaxed" duration={2} spread={2}>
      Loading output
    </Shimmer>
  );
}

function CommandOutputText({ output }: { output: string }) {
  return output.trim().length > 0 ? (
    <pre className="max-h-[min(40vh,320px)] overflow-auto whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-muted-foreground">
      {output}
    </pre>
  ) : (
    <div className="font-sans text-[12px] leading-relaxed text-muted-foreground/60">No output</div>
  );
}

const statusLabel: Record<ToolPart["state"], string> = {
  "approval-requested": "awaiting approval",
  "approval-responded": "approved",
  "input-available": "running",
  "input-streaming": "preparing",
  "output-available": "done",
  "output-denied": "denied",
  "output-error": "failed",
};

function ToolStatusText({ state }: { state: ToolPart["state"] }) {
  if (state === "output-available" || state === "output-error" || state === "approval-responded" || isToolStreamingState(state)) {
    return null;
  }
  return (
    <span className="shrink-0 text-[12px] text-[color:var(--cohere-coral)]">
      {statusLabel[state]}
    </span>
  );
}

export const stepRowClassName = cn(
  "flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-sm py-1.5 text-left",
  "font-sans text-[13px] leading-5 text-muted-foreground outline-none transition-colors",
  "hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring/40",
);

export const stepIconClassName = "size-3.5 shrink-0 stroke-[1.5] text-muted-foreground/60";

export const stepIndentClassName = "pl-6";

export function StepVerb({ streaming, children }: { streaming: boolean; children: string }) {
  return streaming ? (
    <Shimmer as="span" className="shrink-0" duration={2} spread={2}>
      {children}
    </Shimmer>
  ) : (
    <span className="shrink-0">{children}</span>
  );
}

export function StepDetail({ className, children }: { className?: string; children: ReactNode }) {
  return <span className={cn("min-w-0 truncate text-muted-foreground/60", className)}>{children}</span>;
}

function StepFile({ path }: { path: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1" title={path}>
      <FileTypeIcon file={path} className="size-3.5 shrink-0" />
      <span className="truncate text-primary">{pathParts(path).name}</span>
    </span>
  );
}

const TOOL_ICONS: Record<string, LucideIcon> = {
  bash: Terminal,
  read: File,
  edit: Pencil,
  apply_patch: Pencil,
  write: Plus,
  start_process: Terminal,
  stop_process: Terminal,
  process_logs: Terminal,
  thread_read: MessageSquare,
};

function toolIcon(slug: string, state: ToolPart["state"], created: boolean | undefined): LucideIcon {
  if (state === "output-error") return X;
  if (created) return Plus;
  if (slug.startsWith("subagent_")) return Bot;
  if (slug.startsWith("crew_")) return Users;
  return TOOL_ICONS[slug] ?? Wrench;
}

function readPath(slug: string, input: unknown) {
  return slug === "read" && Predicate.isObject(input) && Predicate.isString(input.path) && input.path ? input.path : undefined;
}

export type ToolHeaderProps = {
  slug: string;
  state: ToolPart["state"];
  className?: string;
  input?: unknown;
};

function ToolStepLine({ slug, state, input }: Omit<ToolHeaderProps, "className">) {
  const streaming = isToolStreamingState(state);
  const file = fileToolInput(slug, input);
  const Icon = toolIcon(slug, state, file?.created);
  const path = file?.path ?? readPath(slug, input);
  let verb: string;
  let detail: ReactNode = null;

  if (toolKind(slug) === "command") {
    const command = commandFromInput(input).replace(/\s+/g, " ");
    verb = streaming ? "Running" : command ? "Ran" : "Ran a command";
    detail = command ? <StepDetail className="font-mono text-[12px]">{command}</StepDetail> : null;
  } else if (file) {
    verb = fileOperationLabel(file.created, streaming, state === "output-error");
  } else {
    verb = displayToolLabel(slug);
    const summary = path ? "" : formatToolSummaryLine(slug, input);
    detail = summary ? <StepDetail>{summary}</StepDetail> : null;
  }

  return (
    <>
      <Icon
        className={cn(stepIconClassName, state === "output-error" && "text-destructive/80")}
        aria-hidden="true"
      />
      <StepVerb streaming={streaming}>{verb}</StepVerb>
      {path ? <StepFile path={path} /> : detail}
      <ToolStatusText state={state} />
    </>
  );
}

export const ToolHeader = ({ className, slug, state, input, ...props }: ToolHeaderProps) => (
  <CollapsibleTrigger className={cn(stepRowClassName, className)} {...props}>
    <ToolStepLine slug={slug} state={state} input={input} />
    <span className="sr-only">
      {slug}, {statusLabel[state]}. Toggle for arguments and result.
    </span>
  </CollapsibleTrigger>
);

export type ToolContentProps = ComponentProps<typeof CollapsibleContent>;

export const ToolContent = ({ className, ...props }: ToolContentProps) => (
  <CollapsibleContent
    className={cn(
      "mb-2 ml-6 mt-0.5 overflow-hidden rounded-lg border border-border/60 bg-card/60 text-[12px] text-muted-foreground outline-none empty:hidden",
      "data-closed:animate-out data-closed:fade-out-0 data-closed:slide-out-to-top-1",
      "data-open:animate-in data-open:slide-in-from-top-1",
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
  code,
  language,
  path,
  title,
}: {
  code: string;
  language: BundledLanguage;
  path?: string;
  title: string;
}) {
  const preview = streamingPreviewCode(code);

  return (
    <section className="overflow-hidden text-foreground">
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

export type ToolInputProps = ComponentProps<"div"> & {
  input: ToolPart["input"];
  state: ToolPart["state"];
  slug: string;
};

type ToolInputBodyProps = Omit<ToolInputProps, "state" | "slug">;

function FileToolInputPreview({ className, file, ...props }: Omit<ToolInputBodyProps, "input"> & { file: FileToolInput }) {
  return file.contents.length > 0 ? (
    <div className={cn("divide-y divide-border/50", className)} {...props}>
      {file.contents.map((code, index) => (
        <StreamingCodePreview
          key={index}
          code={code}
          language={languageFromPathOrCode(file.path, code)}
          path={file.path}
          title={file.created ? "Writing" : `Replacement ${index + 1}`}
        />
      ))}
    </div>
  ) : null;
}

function CommandToolInput({ className, input, ...props }: ToolInputBodyProps) {
  const command = commandFromInput(input);

  if (!command) {
    return null;
  }

  return (
    <div className={cn("px-3 pt-2.5", className)} {...props}>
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
    <div className={cn("px-3 py-2.5", className)} {...props}>
      {useKv ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 font-mono text-[12px] leading-relaxed">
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
  const file = fileToolInput(slug, input);

  if (file) {
    return state === "output-available"
      ? null
      : <FileToolInputPreview className={className} file={file} {...props} />;
  }

  if (toolKind(slug) === "command") {
    return <CommandToolInput className={className} input={input} {...props} />;
  }

  return <GenericToolInput className={className} input={input} {...props} />;
};

export type ToolOutputProps = ComponentProps<"div"> & {
  output: ToolPart["output"];
  errorText: ToolPart["errorText"];
  slug: string;
  live?: boolean;
};

function toolOutputToneClassName(slug: string, errorText: ToolPart["errorText"]) {
  if (errorText) return "text-destructive";
  return toolKind(slug) === "command" ? "text-muted-foreground" : "text-foreground/80";
}

function ToolOutputBody({
  output,
  errorText,
  slug,
  live,
}: Pick<ToolOutputProps, "output" | "errorText" | "slug" | "live">) {
  if (errorText) {
    return (
      <pre className="max-h-[min(40vh,320px)] overflow-auto whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-destructive/85">
        {errorText}
      </pre>
    );
  }
  if (toolKind(slug) === "command" && (output == null || typeof output === "string")) {
    return <CommandOutputText output={output ?? ""} />;
  }
  if (isContentDetailsOutput(output)) {
    const deferred = deferredToolContent(output);
    if (deferred && !isToolDiffPayload(output.details.diff)) {
      return <DeferredContentDetailsBody slug={slug} details={output.details} deferred={deferred} live={live} />;
    }
    return (
      <ContentDetailsBody
        slug={slug}
        content={output.content}
        details={output.details}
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
        <CodeBlock code={output} language="json" />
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
  live,
  ...props
}: ToolOutputProps) => {
  if (!(output || errorText) && toolKind(slug) !== "command") {
    return null;
  }

  return (
    <div
      className={cn(
        toolKind(slug) === "command" && "px-3 pb-2.5 pt-2",
        toolKind(slug) === "other" && "border-t border-border/50 px-3 py-2.5",
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          "overflow-x-auto [&_table]:w-full",
          "text-[12px]",
          toolOutputToneClassName(slug, errorText),
        )}
      >
        <ToolOutputBody
          output={output}
          errorText={errorText}
          slug={slug}
          live={live}
        />
      </div>
    </div>
  );
};

export type ExploreToolRowProps = {
  slug: string;
  input?: unknown;
  state: ToolPart["state"];
  onOpen?: () => void;
};

export const ExploreToolRow = ({ slug, input, state, onOpen }: ExploreToolRowProps) => {
  const line = <ToolStepLine slug={slug} state={state} input={input} />;

  return onOpen ? (
    <button
      type="button"
      title={`Open ${formatToolSummaryLine(slug, input) || displayToolLabel(slug)}`}
      onClick={onOpen}
      className={stepRowClassName}
    >
      {line}
    </button>
  ) : (
    <div className={cn(stepRowClassName, "cursor-default hover:text-muted-foreground")}>{line}</div>
  );
};
