import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { Skeleton } from "@autopr/ui/components/skeleton";
import { cn } from "@autopr/ui/lib/utils";
import { Check, CheckCheck, ChevronDown, Columns, ExternalLink, Rows, Refresh, TextWrap } from "@autopr/ui/components/icons";
import { useMemo, useState } from "react";

import { usePierreDiffPreferences } from "#/components/ai-elements/pierre-diff-view";
import { ThreadDiffCodeView } from "#/components/thread/thread-diff-code-view";
import { useAppearance } from "#/lib/appearance";
import { FileTypeIcon, pathParts } from "#/lib/file-type-icon";
import type { GithubPullRequestFile } from "#/lib/github-api";
import { useProjectPullRequestFiles } from "#/lib/project-pull-requests";
import { pullRequestFileKind } from "#/lib/pull-request-file-kind";
import type { ThreadDiffDeepLink } from "#/lib/thread-diff";
import { useViewedSet } from "#/lib/use-viewed-set";

function filePatch(file: GithubPullRequestFile) {
  if (!file.patch) return "";
  const before = file.status === "added" ? "/dev/null" : `a/${file.previousFilename ?? file.filename}`;
  const after = file.status === "removed" ? "/dev/null" : `b/${file.filename}`;
  return `diff --git a/${file.previousFilename ?? file.filename} b/${file.filename}\n--- ${before}\n+++ ${after}\n${file.patch}`;
}

const TOOL_BUTTON = "inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-[color:var(--project-panel-soft)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]";

function CodeGhost() {
  return (
    <div className="space-y-3 p-3">
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="overflow-hidden rounded-lg border border-border">
          <Skeleton className="animate-none h-9 w-full rounded-none" />
          <Skeleton className="animate-none mt-px h-40 w-full rounded-none opacity-60" />
        </div>
      ))}
    </div>
  );
}

export function PullRequestCodeTab({ projectId, number, headSha }: { projectId: string; number: number; headSha: string }) {
  const query = useProjectPullRequestFiles(projectId, number, headSha);
  const { diffStyle, wordWrap, setDiffStyle, setWordWrap } = usePierreDiffPreferences();
  const { hiddenPullRequestFiles } = useAppearance();
  const [viewed, setViewed] = useViewedSet(`autopr.pr-viewed-files.v2:${projectId}:${number}:${headSha}`);
  const [jump, setJump] = useState<ThreadDiffDeepLink>();
  const files = query.data?.files;
  const entries = useMemo(
    () => (files ?? []).map((file) => ({ id: file.filename, file: file.filename, patch: filePatch(file) })),
    [files],
  );
  const hidden = useMemo(() => new Set((files ?? []).flatMap(({ filename }) => {
    const kind = pullRequestFileKind(filename);
    return kind && hiddenPullRequestFiles.includes(kind) ? [filename] : [];
  })), [files, hiddenPullRequestFiles]);

  if (query.isPending) return <CodeGhost />;
  if (query.error) {
    return (
      <div className="m-4 rounded-lg border border-destructive/30 bg-destructive/[0.04] p-4" role="alert">
        <p className="text-sm font-medium text-destructive">Could not load changed files</p>
        <p className="mt-1 text-xs text-muted-foreground">{query.error.message}</p>
        <button type="button" onClick={() => void query.refetch()} className="mt-3 inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs text-foreground hover:bg-[color:var(--project-panel-soft)]"><Refresh className="size-3.5" aria-hidden="true" />Try again</button>
      </div>
    );
  }
  if (!files?.length) return <div className="grid h-full place-items-center p-8 text-sm text-muted-foreground">No changed files were reported.</div>;

  const viewedCount = files.filter((file) => viewed.has(file.filename)).length;
  const allViewed = viewedCount === files.length;
  const countedFiles = files.filter((file) => !hidden.has(file.filename));
  const additions = countedFiles.reduce((sum, file) => sum + file.additions, 0);
  const deletions = countedFiles.reduce((sum, file) => sum + file.deletions, 0);
  const setFileViewed = (filename: string, next: boolean) => setViewed((current) => {
    const updated = new Set(current);
    if (next) updated.add(filename);
    else updated.delete(filename);
    return updated;
  });

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border/70 px-3 text-xs">
        <span className="text-muted-foreground">{files.length} {files.length === 1 ? "file" : "files"}{hidden.size > 0 ? `, ${hidden.size} hidden` : ""}</span>
        <span className="ml-1.5 font-mono text-[11px] tabular-nums text-[color:var(--diff-added)]">+{additions.toLocaleString()}</span>
        <span className="font-mono text-[11px] tabular-nums text-[color:var(--diff-deleted)]">−{deletions.toLocaleString()}</span>
        <span className="flex-1" />
        <button type="button" onClick={() => setViewed(allViewed ? new Set() : new Set(files.map((file) => file.filename)))} className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-muted-foreground hover:bg-[color:var(--project-panel-soft)] hover:text-foreground" title={allViewed ? "Mark all unviewed" : "Mark all viewed"}>
          <CheckCheck className="size-3.5" aria-hidden="true" />
          <span className="tabular-nums">{viewedCount}/{files.length} viewed</span>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger render={<button type="button" className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-foreground hover:bg-[color:var(--project-panel-soft)]" />}>
            Files
            <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-80 w-80 rounded-lg p-1 shadow-lg">
            {files.map((file) => {
              const { name, dir } = pathParts(file.filename);
              return (
                <DropdownMenuItem key={file.filename} className={cn("gap-2 rounded-md px-2 py-1.5", hidden.has(file.filename) && "opacity-50")} onClick={() => setJump((current) => ({ entryId: file.filename, requestId: (current?.requestId ?? 0) + 1 }))}>
                  <FileTypeIcon file={file.filename} className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px]" title={file.filename}>
                    <span className="text-foreground">{name}</span>
                    {dir ? <span className="ml-1.5 text-muted-foreground">{dir}</span> : null}
                  </span>
                  {viewed.has(file.filename) ? <Check className="size-3 shrink-0 text-muted-foreground" aria-label="Viewed" /> : null}
                  <span className="shrink-0 font-mono text-[10px] tabular-nums"><span className="text-[color:var(--diff-added)]">+{file.additions}</span> <span className="text-[color:var(--diff-deleted)]">−{file.deletions}</span></span>
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
        <button type="button" onClick={() => setDiffStyle(diffStyle === "split" ? "unified" : "split")} aria-label={diffStyle === "split" ? "Switch to unified diff" : "Switch to split diff"} title={diffStyle === "split" ? "Unified diff" : "Split diff"} className={TOOL_BUTTON}>
          {diffStyle === "split" ? <Rows className="size-3.5" aria-hidden="true" /> : <Columns className="size-3.5" aria-hidden="true" />}
        </button>
        <button type="button" onClick={() => setWordWrap(!wordWrap)} aria-pressed={wordWrap} aria-label="Toggle line wrapping" title="Wrap lines" className={cn(TOOL_BUTTON, wordWrap && "bg-[color:var(--project-panel-soft)] text-foreground")}>
          <TextWrap className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      {files.some((file) => !file.patch) ? (
        <div className="minimal-scrollbar flex max-h-16 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 overflow-y-auto border-b border-border/70 px-3 py-1.5 text-[11px] text-muted-foreground">
          <span>No inline diff from GitHub:</span>
          {files.filter((file) => !file.patch).map((file) => (
            <a key={file.filename} href={file.blobUrl} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 font-mono text-foreground hover:underline" title={`Open ${file.filename} on GitHub`}>
              <span className="truncate">{pathParts(file.filename).name}</span>
              <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
            </a>
          ))}
        </div>
      ) : null}
      <ThreadDiffCodeView
        key={hiddenPullRequestFiles.join()}
        initiallyCollapsed={hidden}
        entries={entries}
        threadId={`pull:${projectId}:${number}:${headSha}`}
        viewedEntryIds={viewed}
        deepLink={jump}
        onViewedChange={setFileViewed}
        linkable={false}
      />
    </div>
  );
}
