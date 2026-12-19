import { cn } from "@autopr/ui/lib/utils";
import {
  parseDiffFromFile,
  parsePatchFiles,
  type CodeViewItem,
  type CodeViewLineSelection,
  type CodeViewOptions,
  type SelectedLineRange,
  type ThemeTypes,
} from "@pierre/diffs";
import { CodeView, type CodeViewHandle } from "@pierre/diffs/react";
import { Chain, Check, ChevronDown, ChevronRight, Copy } from "@autopr/ui/components/icons";
import { useTheme } from "next-themes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { PierreDiffWorkerPool } from "#/components/ai-elements/pierre-diff-renderer";
import { usePierreDiffPreferences } from "#/components/ai-elements/pierre-diff-view";
import { useCodeText } from "#/lib/appearance";
import { DIFF_ICON_CSS } from "#/lib/diff-icon-css";
import { pathParts } from "#/lib/file-type-icon";
import {
  createDiffPromptContext,
  stringHash,
  type DiffCodeEntry,
  type DiffPromptContext,
  type ThreadDiffDeepLink,
} from "#/lib/thread-diff";

function createThreadDiffCodeViewItem(
  entry: DiffCodeEntry,
  threadId: string,
  collapsed: boolean,
): CodeViewItem<undefined> {
  const source = entry.patch || `${entry.oldContent ?? ""}\0${entry.newContent ?? ""}`;
  const contentHash = stringHash(source);
  const cacheKey = `autopr:${threadId}:${entry.id}:${contentHash.toString(36)}`;
  const version = contentHash * 2 + (collapsed ? 1 : 0);

  if (entry.patch) {
    try {
      const fileDiff = parsePatchFiles(entry.patch, { cacheKeyPrefix: cacheKey, throwOnError: true })[0]?.files[0];
      if (fileDiff) {
        return { id: entry.id, type: "diff", fileDiff, collapsed, version };
      }
    } catch {
    }
  }

  if (typeof entry.newContent === "string") {
    const fileDiff = parseDiffFromFile(
      {
        name: entry.file,
        contents: entry.oldContent ?? "",
        cacheKey: `${cacheKey}:before`,
      },
      {
        name: entry.file,
        contents: entry.newContent,
        cacheKey: `${cacheKey}:after`,
      },
    );
    fileDiff.cacheKey = cacheKey;
    return { id: entry.id, type: "diff", fileDiff, collapsed, version };
  }

  return {
    id: entry.id,
    type: "file",
    file: {
      name: entry.file,
      contents: "Diff content is unavailable for this stored change.",
      cacheKey,
    },
    collapsed,
    version,
  };
}

function sameDiffEntries(shown: DiffCodeEntry[], latest: DiffCodeEntry[]) {
  return shown.length === latest.length && latest.every((entry, index) => {
    const known = shown[index];
    return entry === known || (entry.id === known.id && entry.file === known.file && entry.patch === known.patch
      && entry.oldContent === known.oldContent && entry.newContent === known.newContent);
  });
}

function createThreadDiffItemParser(threadId: string) {
  const cache = new WeakMap<DiffCodeEntry, CodeViewItem<undefined>>();
  return (entry: DiffCodeEntry) => {
    const cached = cache.get(entry);
    if (cached) return cached;
    const item = createThreadDiffCodeViewItem(entry, threadId, false);
    cache.set(entry, item);
    return item;
  };
}

const CODE_VIEW_CSS = `
[data-diffs-header] {
  container-name: autopr-sticky-diff-header;
  container-type: scroll-state;
  border: 1px solid var(--project-line, var(--border));
  border-bottom: 0;
  border-radius: 8px 8px 0 0;
  background: color-mix(
    in srgb,
    var(--project-panel-soft, var(--muted)) 58%,
    var(--project-panel, var(--background))
  );
}

[data-diffs-header] ~ [data-diff],
[data-diffs-header] ~ [data-file] {
  overflow: clip;
  border: 1px solid var(--project-line, var(--border));
  border-top: 0;
  border-radius: 0 0 8px 8px;
}

@container autopr-sticky-diff-header scroll-state(stuck: top) {
  [data-diffs-header]::after {
    position: absolute;
    inset: auto 0 -1px;
    height: 1px;
    content: '';
    background: var(--project-selected-strong, var(--border));
    opacity: 0.65;
  }
}
${DIFF_ICON_CSS}
`;

function getStickyList(codeViewRoot: HTMLDivElement) {
  const scrollScaffold = codeViewRoot.firstElementChild;
  const stickyList = scrollScaffold?.lastElementChild;
  return stickyList instanceof HTMLDivElement ? stickyList : undefined;
}

function alignShortListToTop(stickyList: HTMLDivElement) {
  const top = Number.parseFloat(stickyList.style.top);
  if (!Number.isFinite(top) || top <= 0) return;

  stickyList.style.setProperty("top", "0px");
  stickyList.style.setProperty("bottom", "auto");
}

function highlightedRange(element: HTMLElement, fallback: SelectedLineRange): SelectedLineRange {
  const selectedRows = element.querySelectorAll<HTMLElement>(
    "[data-gutter] [data-selected-line][data-column-number]",
  );
  const additions = new Set<number>();
  const deletions = new Set<number>();
  const context = new Set<number>();

  for (const row of selectedRows) {
    const lineNumber = Number.parseInt(row.dataset.columnNumber ?? "", 10);
    if (!Number.isFinite(lineNumber)) continue;
    const lineType = row.dataset.lineType;
    if (lineType === "change-addition") additions.add(lineNumber);
    else if (lineType === "change-deletion") deletions.add(lineNumber);
    else if (lineType === "context" || lineType === "context-expanded") context.add(lineNumber);
  }

  const fallbackSide = fallback.side ?? "additions";
  const fallbackEndSide = fallback.endSide ?? fallbackSide;
  let side = fallbackSide;
  let numbers: number[];

  if (additions.size > 0 && deletions.size === 0) {
    side = "additions";
    numbers = [...additions, ...context];
  } else if (deletions.size > 0 && additions.size === 0) {
    side = "deletions";
    numbers = [...deletions, ...context];
  } else if (fallbackSide === fallbackEndSide) {
    side = fallbackSide;
    numbers = [
      ...(side === "additions" ? additions : deletions),
      ...context,
    ];
  } else if (additions.size >= deletions.size && additions.size > 0) {
    side = "additions";
    numbers = [...additions, ...context];
  } else if (deletions.size > 0) {
    side = "deletions";
    numbers = [...deletions, ...context];
  } else {
    numbers = [...context];
  }

  if (numbers.length === 0) {
    if (fallbackSide !== fallbackEndSide) return fallback;
    return {
      start: Math.min(fallback.start, fallback.end),
      end: Math.max(fallback.start, fallback.end),
      side: fallbackSide,
    };
  }

  return {
    start: Math.min(...numbers),
    end: Math.max(...numbers),
    side,
  };
}

function linkForSelection(entry: DiffCodeEntry, range?: SelectedLineRange) {
  const url = new URL(window.location.href);
  url.searchParams.set("diff", entry.id);
  url.searchParams.set("diffFile", entry.file);
  if (range) {
    url.searchParams.set("line", String(range.start));
    url.searchParams.set("lineEnd", String(range.end));
    url.searchParams.set("side", range.side ?? "additions");
    url.searchParams.set("endSide", range.endSide ?? range.side ?? "additions");
  } else {
    url.searchParams.delete("line");
    url.searchParams.delete("lineEnd");
    url.searchParams.delete("side");
    url.searchParams.delete("endSide");
  }
  return url;
}

async function copyUrl(url: URL) {
  window.history.replaceState(window.history.state, "", url);
  await navigator.clipboard.writeText(url.toString());
}

function CollapseButton({ collapsed, onClick }: { collapsed: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex size-6 items-center justify-center rounded-[4px] text-muted-foreground transition-colors hover:bg-[color:var(--project-panel-soft)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]"
      aria-label={collapsed ? "Expand diff" : "Collapse diff"}
    >
      {collapsed
        ? <ChevronRight className="size-4" aria-hidden="true" />
        : <ChevronDown className="size-4" aria-hidden="true" />}
    </button>
  );
}

function HeaderMetadata({
  entry,
  copied,
  viewed,
  onCopy,
  onViewedChange,
}: {
  entry: DiffCodeEntry;
  copied: boolean;
  viewed: boolean;
  onCopy?: () => void;
  onViewedChange: (viewed: boolean) => void;
}) {
  return (
    <span className="flex items-center gap-1.5 pr-1">
      {onCopy ? <button
        type="button"
        onClick={onCopy}
        className="inline-flex size-6 items-center justify-center rounded-[4px] text-muted-foreground transition-colors hover:bg-[color:var(--project-panel-soft)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]"
        aria-label={`Copy link to ${entry.file}`}
        title="Copy link to file"
      >
        {copied ? <Check className="size-3.5 text-[color:var(--project-selected-strong)]" aria-hidden="true" /> : <Chain className="size-3.5" aria-hidden="true" />}
      </button> : null}
      <button
        type="button"
        role="checkbox"
        aria-checked={viewed}
        aria-label={viewed ? `Mark ${entry.file} unviewed` : `Mark ${entry.file} viewed`}
        title={viewed ? "Mark unviewed" : "Mark viewed"}
        onClick={() => onViewedChange(!viewed)}
        className={cn(
          "inline-flex size-3.5 shrink-0 items-center justify-center rounded-[3px] border transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]",
          viewed
            ? "border-[color:var(--project-selected-strong)] bg-[color:var(--project-selected-strong)] text-[color:var(--framer-on-primary)] hover:opacity-[0.85]"
            : "border-border bg-background text-transparent hover:border-[color:var(--project-selected-strong)] hover:text-[color:var(--project-selected-strong)]",
        )}
      >
        <Check className="size-2.5" strokeWidth={2} aria-hidden="true" />
      </button>
    </span>
  );
}

export function ThreadDiffCodeView({
  entries: latestEntries,
  threadId,
  viewedEntryIds,
  deepLink,
  onViewedChange,
  onAddPromptContext,
  linkable = true,
  initiallyCollapsed,
}: {
  entries: DiffCodeEntry[];
  threadId: string;
  viewedEntryIds: Set<string>;
  deepLink?: ThreadDiffDeepLink;
  onViewedChange: (entryId: string, viewed: boolean) => void;
  onAddPromptContext?: (context: DiffPromptContext) => void;
  linkable?: boolean;
  initiallyCollapsed?: ReadonlySet<string>;
}) {
  const { resolvedTheme } = useTheme();
  const { diffStyle, lineDiffType, wordWrap } = usePierreDiffPreferences();
  const { lineHeight } = useCodeText();
  const viewerRef = useRef<CodeViewHandle<undefined, undefined> | null>(null);
  const codeViewRootRef = useRef<HTMLDivElement | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const collapseAnchorFrameRef = useRef<number | undefined>(undefined);
  const selectionClearFrameRef = useRef<number | undefined>(undefined);
  const appliedDeepLinkRef = useRef<string | undefined>(undefined);
  const [collapsedEntryIds, setCollapsedEntryIds] = useState<Set<string>>(() => new Set(initiallyCollapsed));
  const [selectedLines, setSelectedLines] = useState<CodeViewLineSelection | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<string | undefined>();
  const [entries, setEntries] = useState(latestEntries);
  if (entries !== latestEntries && !sameDiffEntries(entries, latestEntries)) setEntries(latestEntries);

  const entryById = useMemo(() => new Map(entries.map((entry) => [entry.id, entry])), [entries]);
  const parseEntry = useMemo(() => createThreadDiffItemParser(threadId), [threadId]);
  const items = useMemo(
    () => entries.map((entry) => {
      const item = parseEntry(entry);
      if (!collapsedEntryIds.has(item.id)) return item;
      return { ...item, collapsed: true, version: (item.version ?? 0) + 1 };
    }),
    [collapsedEntryIds, entries, parseEntry],
  );

  useEffect(() => () => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    if (collapseAnchorFrameRef.current !== undefined) cancelAnimationFrame(collapseAnchorFrameRef.current);
    if (selectionClearFrameRef.current !== undefined) cancelAnimationFrame(selectionClearFrameRef.current);
  }, []);

  useEffect(() => {
    const root = codeViewRootRef.current;
    if (!root) return;

    const stickyList = getStickyList(root);
    if (!stickyList) return;

    alignShortListToTop(stickyList);
    const observer = new MutationObserver(() => alignShortListToTop(stickyList));
    observer.observe(stickyList, { attributes: true, attributeFilter: ["style"] });
    return () => observer.disconnect();
  }, []);

  const showCopied = useCallback((target: string) => {
    setCopiedTarget(target);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => setCopiedTarget(undefined), 1_600);
  }, []);

  const toggleCollapsed = useCallback((entryId: string) => {
    const viewer = viewerRef.current?.getInstance();
    const itemTop = viewer?.getTopForItem(entryId);
    const shouldAnchor = viewer != null && itemTop != null && itemTop < viewer.getScrollTop();

    setCollapsedEntryIds((current) => {
      const next = new Set(current);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });

    if (shouldAnchor) {
      if (collapseAnchorFrameRef.current !== undefined) {
        cancelAnimationFrame(collapseAnchorFrameRef.current);
      }
      collapseAnchorFrameRef.current = requestAnimationFrame(() => {
        collapseAnchorFrameRef.current = undefined;
        viewerRef.current?.scrollTo({
          type: "item",
          id: entryId,
          align: "start",
          behavior: "instant",
        });
      });
    }
  }, []);

  const copyEntryLink = useCallback(async (entry: DiffCodeEntry, range?: SelectedLineRange) => {
    try {
      await copyUrl(linkForSelection(entry, range));
      showCopied(range ? `selection:${entry.id}` : entry.id);
    } catch {
    }
  }, [showCopied]);

  const handleSelectionEnd = useCallback((range: SelectedLineRange | null, itemId: string) => {
    const entry = entryById.get(itemId);
    if (!range || !entry || !linkable) return;
    window.history.replaceState(window.history.state, "", linkForSelection(entry, range));
  }, [entryById, linkable]);

  const options = useMemo<CodeViewOptions<undefined, undefined>>(
    () => ({
      themeType: (resolvedTheme === "light" ? "light" : "dark") satisfies ThemeTypes,
      diffStyle,
      diffIndicators: "bars",
      overflow: wordWrap ? "wrap" : "scroll",
      disableLineNumbers: false,
      disableBackground: false,
      lineDiffType,
      maxLineDiffLength: 1000,
      tokenizeMaxLineLength: 1000,
      expansionLineCount: 20,
      hunkSeparators: "line-info-basic",
      lineHoverHighlight: "both",
      enableLineSelection: Boolean(onAddPromptContext),
      enableGutterUtility: Boolean(onAddPromptContext),
      stickyHeaders: true,
      pointerEventsOnScroll: false,
      layout: { paddingTop: 8, paddingBottom: 12, gap: 8 },
      itemMetrics: { lineHeight },
      unsafeCSS: CODE_VIEW_CSS,
      onGutterUtilityClick(range, context) {
        const entry = entryById.get(context.item.id);
        if (entry && context.item.type === "diff") {
          const normalizedRange = context.element ? highlightedRange(context.element, range) : range;
          onAddPromptContext?.(createDiffPromptContext(entry, normalizedRange));
          if (selectionClearFrameRef.current !== undefined) {
            cancelAnimationFrame(selectionClearFrameRef.current);
          }
          selectionClearFrameRef.current = requestAnimationFrame(() => {
            selectionClearFrameRef.current = undefined;
            setSelectedLines(null);
            viewerRef.current?.clearSelectedLines();
          });
        }
      },
      onLineSelectionEnd(range, context) {
        handleSelectionEnd(range, context.item.id);
      },
    }),
    [diffStyle, entryById, handleSelectionEnd, lineDiffType, lineHeight, onAddPromptContext, resolvedTheme, wordWrap],
  );

  useEffect(() => {
    if (!deepLink) return;
    const targetEntry = entryById.get(deepLink.entryId)
      ?? entries.find((entry) => entry.file === deepLink.file);
    if (!targetEntry) return;

    const targetKey = JSON.stringify([
      targetEntry.id,
      deepLink.requestId,
      deepLink.start,
      deepLink.end,
      deepLink.side,
      deepLink.endSide,
    ]);
    if (appliedDeepLinkRef.current === targetKey) return;
    if (collapsedEntryIds.has(targetEntry.id)) {
      setCollapsedEntryIds((current) => {
        const next = new Set(current);
        next.delete(targetEntry.id);
        return next;
      });
      return;
    }

    const frame = requestAnimationFrame(() => {
      const viewer = viewerRef.current;
      if (!viewer) return;
      if (deepLink.start !== undefined) {
        const range: SelectedLineRange = {
          start: deepLink.start,
          end: deepLink.end ?? deepLink.start,
          side: deepLink.side ?? "additions",
          endSide: deepLink.endSide ?? deepLink.side ?? "additions",
        };
        setSelectedLines({ id: targetEntry.id, range });
        viewer.setSelectedLines({ id: targetEntry.id, range });
        viewer.scrollTo({ type: "range", id: targetEntry.id, range, align: "center", behavior: "smooth-auto" });
      } else {
        viewer.scrollTo({ type: "item", id: targetEntry.id, align: "start", behavior: "smooth-auto" });
      }
      appliedDeepLinkRef.current = targetKey;
    });
    return () => cancelAnimationFrame(frame);
  }, [collapsedEntryIds, deepLink, entries, entryById]);

  const renderHeaderPrefix = useCallback((item: CodeViewItem<undefined>) => {
    const entry = entryById.get(item.id);
    if (!entry) return null;
    return (
      <span className="flex items-center">
        <CollapseButton collapsed={item.collapsed === true} onClick={() => toggleCollapsed(item.id)} />
      </span>
    );
  }, [entryById, toggleCollapsed]);

  const renderHeaderMetadata = useCallback((item: CodeViewItem<undefined>) => {
    const entry = entryById.get(item.id);
    if (!entry) return null;
    return (
      <HeaderMetadata
        entry={entry}
        copied={copiedTarget === entry.id}
        viewed={viewedEntryIds.has(entry.id)}
        onCopy={linkable ? () => void copyEntryLink(entry) : undefined}
        onViewedChange={(viewed) => onViewedChange(entry.id, viewed)}
      />
    );
  }, [copiedTarget, copyEntryLink, entryById, linkable, onViewedChange, viewedEntryIds]);

  const selectedEntry = selectedLines ? entryById.get(selectedLines.id) : undefined;
  const selectedRange = selectedLines?.range;
  const selectionLabel = selectedEntry && selectedRange
    ? `${pathParts(selectedEntry.file).name}:${selectedRange.start}${selectedRange.end !== selectedRange.start ? `–${selectedRange.end}` : ""}`
    : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {linkable && selectedEntry && selectedRange ? (
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-[color:var(--project-panel-soft)] px-3">
          <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground">
            Selected <span className="font-medium text-foreground">{selectionLabel}</span>
          </span>
          <button
            type="button"
            onClick={() => void copyEntryLink(selectedEntry, selectedRange)}
            className="inline-flex h-6 items-center gap-1.5 rounded-[4px] px-2 font-mono text-[10px] text-muted-foreground transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]"
          >
            {copiedTarget === `selection:${selectedEntry.id}`
              ? <Check className="size-3.5 text-[color:var(--project-selected-strong)]" aria-hidden="true" />
              : <Copy className="size-3.5" aria-hidden="true" />}
            {copiedTarget === `selection:${selectedEntry.id}` ? "Copied" : "Copy link"}
          </button>
        </div>
      ) : null}
      <PierreDiffWorkerPool>
        <CodeView
          ref={viewerRef}
          containerRef={codeViewRootRef}
          className="thread-diff-code-view diff-panel-view minimal-scrollbar min-h-0 flex-1 overflow-auto overscroll-contain bg-background [contain:strict] [overflow-anchor:none] [will-change:scroll-position]"
          items={items}
          options={options}
          selectedLines={selectedLines}
          onSelectedLinesChange={setSelectedLines}
          renderHeaderPrefix={renderHeaderPrefix}
          renderHeaderMetadata={renderHeaderMetadata}
        />
      </PierreDiffWorkerPool>
    </div>
  );
}
