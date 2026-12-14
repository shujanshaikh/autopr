import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@autopr/ui/components/collapsible";
import { cn } from "@autopr/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { useConvex } from "convex/react";
import { ChevronRight } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { Fragment, isValidElement, useState } from "react";
import type { BundledLanguage } from "shiki";

import { api } from "@autopr/backend/convex/_generated/api";
import { deferredToolContent, type DeferredToolContent } from "@autopr/shared/deferred-tool-content";
import { fileToolInput, type FileToolInput } from "@autopr/shared/machine-tool-parts";
import {
  commandFromInput,
  commandLabel,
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
      className={cn(
        "group w-full min-w-0 overflow-hidden text-left font-mono text-[11px] leading-tight text-muted-foreground/70",
        className
      )}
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

  if (isToolDiffPayload(details.diff)) {
    return <ToolDiffView diff={details.diff} pathLine={path} />;
  }

  return (
    <div className="space-y-1.5">
      {path ? <p className="break-all text-[10px] leading-snug text-muted-foreground/80">{path}</p> : null}
      <div className="max-h-[min(55vh,520px)] overflow-auto border border-border/50">
        <CodeBlock code={content} language={PLAIN_TEXT_LANG} />
      </div>
    </div>
  );
}

function DeferredContentDetailsBody({
  slug,
  details,
  deferred,
}: {
  slug: string;
  details: Record<string, unknown>;
  deferred: DeferredToolContent;
}) {
  const convex = useConvex();
  const { threadId, messageId, piece, toolCallId } = deferred;
  const query = useQuery({
    queryKey: ["tool-content", threadId, messageId, piece, toolCallId],
    queryFn: async () => {
      const content = await convex.action(api.messages.loadToolContent, { threadId, messageId, piece, toolCallId });
      if (content === null) throw new Error("This output is no longer available.");
      return content;
    },
    staleTime: Infinity,
    retry: 1,
  });

  if (query.data !== undefined) return <ContentDetailsBody slug={slug} content={query.data} details={details} />;
  if (query.error) {
    return (
      <div role="alert" className="font-sans text-[12px] leading-relaxed text-muted-foreground">
        Could not load this output.{" "}
        <button type="button" onClick={() => void query.refetch()} className="text-foreground underline underline-offset-4">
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
};

function fileActionToneClassName(failed: boolean, streaming: boolean) {
  if (failed) return "text-destructive";
  return streaming ? "text-muted-foreground/70" : "text-muted-foreground/65";
}

function showsFileApprovalStatus(state: ToolPart["state"]) {
  return state === "approval-requested" ||
    state === "approval-responded" ||
    state === "output-denied";
}

type ToolHeaderVariantProps = Omit<ToolHeaderProps, "input"> & { streaming: boolean };

function CommandToolHeader({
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
  file,
  streaming,
  ...props
}: ToolHeaderVariantProps & { file: FileToolInput }) {
  const filePath = file.path ?? "";
  const { name, dir } = pathParts(filePath || "file");
  const displayDir = shortDirectory(dir);
  const action = fileOperationLabel(file.created, isToolStreamingState(state), state === "output-error");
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
}: {
  label: string;
  summary: string;
}) {
  return (
    <span className="flex min-w-0 items-baseline gap-1.5">
      <span className="shrink-0 font-medium text-muted-foreground">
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
  const lineText = [label, summary].filter(Boolean).join(" ");

  return (
    <CollapsibleTrigger
      className={cn(
        "flex w-full cursor-pointer items-center gap-2 py-0.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring",
        className
      )}
      {...props}
    >
      <span className="min-w-0 flex-1 overflow-hidden text-left">
        {streaming ? (
          <Shimmer
            as="span"
            className="block max-w-full truncate align-baseline text-[11px]"
            duration={2}
            spread={2}
          >
            {lineText || label}
          </Shimmer>
        ) : (
          <ToolHeaderLine label={label} summary={summary} />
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
  ...props
}: ToolHeaderProps) => {
  const streaming = isToolStreamingState(state);

  const file = fileToolInput(slug, input);

  if (toolKind(slug) === "command") {
    return (
      <CommandToolHeader
        className={className}
        slug={slug}
        state={state}
        label={commandLabel(input)}
        streaming={streaming}
        {...props}
      />
    );
  }

  if (file) {
    return (
      <FileToolHeader
        className={className}
        slug={slug}
        state={state}
        file={file}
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
      label={displayToolLabel(slug)}
      summary={formatToolSummaryLine(slug, input)}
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
      "group-data-[tool=command]:m-0 group-data-[tool=command]:space-y-0 group-data-[tool=command]:p-0",
      "group-data-[tool=file]:m-0 group-data-[tool=file]:p-0 group-data-[tool=file]:pt-0",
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
    <section className="overflow-hidden border border-border/60 bg-card text-foreground">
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
    <div className={cn("space-y-3", className)} {...props}>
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
};

function toolOutputToneClassName(slug: string, errorText: ToolPart["errorText"]) {
  if (errorText) return "text-destructive";
  return toolKind(slug) === "command" ? "text-muted-foreground" : "text-foreground/80";
}

function ToolOutputBody({
  output,
  errorText,
  slug,
}: Pick<ToolOutputProps, "output" | "errorText" | "slug">) {
  if (errorText) {
    return (
      <div className="max-h-[min(40vh,320px)] overflow-auto whitespace-pre-wrap break-words py-0.5 text-[12px] leading-relaxed text-destructive">
        {errorText}
      </div>
    );
  }
  if (toolKind(slug) === "command" && !output) {
    return <div className="font-sans text-[12px] leading-relaxed text-muted-foreground/60">No output</div>;
  }
  if (isContentDetailsOutput(output)) {
    const deferred = deferredToolContent(output);
    if (deferred && !isToolDiffPayload(output.details.diff)) {
      return <DeferredContentDetailsBody slug={slug} details={output.details} deferred={deferred} />;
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
        <CodeBlock
          className={cn(
            toolKind(slug) === "command" &&
              "rounded-none border-0 bg-transparent text-muted-foreground [&_pre]:!bg-transparent [&_pre]:!p-0 [&_pre]:!text-inherit [&_code]:!text-[12px] [&_code]:!leading-relaxed dark:[&_pre]:!bg-transparent dark:[&_pre]:!text-inherit"
          )}
          code={output}
          language={toolKind(slug) === "command" ? PLAIN_TEXT_LANG : "json"}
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
  ...props
}: ToolOutputProps) => {
  if (!(output || errorText) && toolKind(slug) !== "command") {
    return null;
  }

  return (
    <div
      className={cn(
        "mt-1.5 space-y-0.5 pt-1",
        toolKind(slug) === "command" && "m-0 px-3.5 pb-3 pt-2.5",
        toolKind(slug) === "file" && "m-0 p-0",
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          "overflow-x-auto [&_table]:w-full",
          toolKind(slug) === "command" ? "text-[12px]" : "text-[13px]",
          toolOutputToneClassName(slug, errorText),
        )}
      >
        <ToolOutputBody
          output={output}
          errorText={errorText}
          slug={slug}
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
  const label = displayToolLabel(slug);
  const summary = formatToolSummaryLine(slug, input);
  const streaming = isToolStreamingState(state);
  const className = "flex w-full items-center gap-2 py-0.5 font-mono text-[11px] leading-tight text-muted-foreground/60";
  const content = (
    <>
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
    </>
  );

  return onOpen ? (
    <button
      type="button"
      title={`Open ${summary || label}`}
      onClick={onOpen}
      className={cn(
        className,
        "-mx-1 w-[calc(100%+0.5rem)] cursor-pointer rounded-sm px-1 text-left outline-none transition-colors hover:bg-foreground/[0.05] focus-visible:ring-1 focus-visible:ring-ring",
      )}
    >
      {content}
    </button>
  ) : (
    <div className={className}>{content}</div>
  );
};
