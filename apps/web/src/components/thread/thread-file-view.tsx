import type { CodeViewItem, CodeViewOptions } from "@pierre/diffs";
import { CodeView } from "@pierre/diffs/react";
import { Check, Code, Copy, Eye, X } from "@autopr/ui/components/icons";
import { useTheme } from "next-themes";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";

import { PierreDiffWorkerPool } from "#/components/ai-elements/pierre-diff-renderer";
import { usePierreDiffPreferences } from "#/components/ai-elements/pierre-diff-view";
import { useAppearance, useCodeText } from "#/lib/appearance";
import { pathParts } from "#/lib/file-type-icon";
import { stringHash } from "#/lib/thread-diff";
import { useThreadFile } from "#/lib/thread-files-query";
import { ThreadDiffErrorState } from "./thread-diff-panel-states";

const ThreadFileMarkdown = lazy(() =>
  import("./thread-file-markdown").then((module) => ({ default: module.ThreadFileMarkdown })),
);

const COPIED_MS = 1_600;
const MARKDOWN_FILE = /\.(md|markdown)$/i;

function formatBytes(bytes: number) {
  if (bytes < 1_000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function CopyPathButton({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <button
      type="button"
      aria-label={copied ? "Copied path" : "Copy path"}
      title={copied ? "Copied" : "Copy path"}
      onClick={() => void navigator.clipboard.writeText(path).then(() => setCopied(true), () => undefined)}
      className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]"
    >
      {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
    </button>
  );
}

function FileCode({ threadId, path, content }: { threadId: string; path: string; content: string }) {
  const { resolvedTheme } = useTheme();
  const { wordWrap } = usePierreDiffPreferences();
  const { lineHeight } = useCodeText();
  const items = useMemo<CodeViewItem<undefined>[]>(() => {
    const version = stringHash(content);
    return [{
      id: path,
      type: "file",
      file: { name: path, contents: content, cacheKey: `autopr:${threadId}:file:${path}:${version.toString(36)}` },
      version,
    }];
  }, [content, path, threadId]);
  const options = useMemo<CodeViewOptions<undefined, undefined>>(() => ({
    themeType: resolvedTheme === "light" ? "light" : "dark",
    overflow: wordWrap ? "wrap" : "scroll",
    disableFileHeader: true,
    tokenizeMaxLineLength: 1_000,
    layout: { paddingTop: 0, paddingBottom: 12, gap: 0 },
    itemMetrics: { lineHeight },
  }), [lineHeight, resolvedTheme, wordWrap]);

  return (
    <PierreDiffWorkerPool>
      <CodeView
        className="diff-panel-view minimal-scrollbar min-h-0 flex-1 overflow-auto overscroll-contain bg-[var(--project-panel,var(--background))] [contain:strict] [overflow-anchor:none]"
        items={items}
        options={options}
      />
    </PierreDiffWorkerPool>
  );
}

function FileNotice({ children }: { children: string }) {
  return <div role="status" className="grid flex-1 place-items-center px-8 text-center text-[13px] text-muted-foreground">{children}</div>;
}

export function ThreadFileView({ projectId, threadId, active, changeKey, path, onOpenPath, onClose }: {
  projectId: string;
  threadId: string;
  active: boolean;
  changeKey: string;
  path: string;
  onOpenPath: (path: string) => void;
  onClose: () => void;
}) {
  const file = useThreadFile({ projectId, threadId, active, changeKey, path });
  const { name, dir } = pathParts(path);
  const content = file.error ? undefined : file.data;
  const { markdownView } = useAppearance();
  const [chosenView, setChosenView] = useState<typeof markdownView>();
  const markdown = MARKDOWN_FILE.test(path);
  const previewing = markdown && (chosenView ?? markdownView) === "preview";

  return (
    <section aria-label={path} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-10 shrink-0 items-center gap-0.5 border-b border-border/70 pl-3.5 pr-2">
        <p className="min-w-0 flex-1 truncate text-[13px]" title={path}>
          <span className="text-foreground/90">{name}</span>
          {dir ? <span className="ml-2 text-muted-foreground/70">{dir}</span> : null}
        </p>
        {markdown ? (
          <button
            type="button"
            aria-label={previewing ? "Show source" : "Show preview"}
            title={previewing ? "Show source" : "Show preview"}
            onClick={() => setChosenView(previewing ? "source" : "preview")}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]"
          >
            {previewing ? <Code className="size-3.5" aria-hidden="true" /> : <Eye className="size-3.5" aria-hidden="true" />}
          </button>
        ) : null}
        <CopyPathButton path={path} />
        <button
          type="button"
          aria-label={`Close ${name}`}
          title="Close file"
          onClick={onClose}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </header>
      {content?.kind === "text" && content.truncated ? (
        <p className="shrink-0 border-b border-border/70 px-3.5 py-1.5 text-xs text-muted-foreground">
          This file is {formatBytes(content.size)}, so only the start of it is shown.
        </p>
      ) : null}
      {!content ? (
        file.error
          ? <ThreadDiffErrorState title="Could not open the file" message={file.error.message} onRetry={file.refresh} />
          : <FileNotice>Opening file…</FileNotice>
      ) : content.kind === "too-large" ? (
        <FileNotice>This file is over 5 MB, so it is not shown here.</FileNotice>
      ) : content.kind === "binary" ? (
        <FileNotice>{`This is a binary file (${formatBytes(content.size)}), so there is no text to show.`}</FileNotice>
      ) : content.content === "" ? (
        <FileNotice>This file is empty.</FileNotice>
      ) : previewing ? (
        <div className="minimal-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
          <Suspense fallback={null}>
            <ThreadFileMarkdown key={path} path={path} content={content.content} onOpenPath={onOpenPath} />
          </Suspense>
        </div>
      ) : (
        <FileCode threadId={threadId} path={path} content={content.content} />
      )}
    </section>
  );
}
