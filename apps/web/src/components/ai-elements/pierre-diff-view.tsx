import { lazy, Suspense, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";

import { useCodeText } from "#/lib/appearance";
import { createStoredState } from "#/lib/stored-state";

const DEFERRED_RENDER_CHANGED_LINES = 500;
const MAX_AUTO_RENDERED_CHANGED_LINES = 5_000;
const DIFF_HUNK_SEPARATOR_PX = 32;
const DIFF_PADDING_PX = 8;

export type PierreDiffStyle = "unified" | "split";
export type PierreLineDiffType = "word-alt" | "none";

type PierreDiffPreferenceState = {
  diffStyle: PierreDiffStyle;
  lineDiffType: PierreLineDiffType;
  wordWrap: boolean;
  autoRefresh: boolean;
};

const diffPreferences = createStoredState<PierreDiffPreferenceState>("autopr.diff.preferences.v1", (stored) => ({
  diffStyle: stored.diffStyle === "split" ? "split" : "unified",
  lineDiffType: stored.lineDiffType === "word-alt" ? "word-alt" : "none",
  wordWrap: stored.wordWrap !== false,
  autoRefresh: stored.autoRefresh !== false,
}));

const setDiffStyle = (diffStyle: PierreDiffStyle) => diffPreferences.update({ diffStyle });
const setSimilarChanges = (enabled: boolean) => diffPreferences.update({ lineDiffType: enabled ? "word-alt" : "none" });
const setWordWrap = (wordWrap: boolean) => diffPreferences.update({ wordWrap });
const setAutoRefresh = (autoRefresh: boolean) => diffPreferences.update({ autoRefresh });

let terminateWorkerPool: (() => void) | undefined;

export function registerPierreDiffWorkerPoolTermination(terminate: () => void) {
  terminateWorkerPool = terminate;
}

const LazyPierreDiffRenderer = lazy(() =>
  import("./pierre-diff-renderer").then((module) => ({ default: module.PierreDiffRenderer })),
);

export function PierreDiffWorkerPoolProvider({ children }: { children: ReactNode }) {
  useEffect(() => () => terminateWorkerPool?.(), []);
  return children;
}

export function usePierreDiffPreferences() {
  const preferences = useSyncExternalStore(diffPreferences.subscribe, diffPreferences.read, () => diffPreferences.initial);
  return {
    ...preferences,
    similarChanges: preferences.lineDiffType !== "none",
    setDiffStyle,
    setSimilarChanges,
    setWordWrap,
    setAutoRefresh,
  };
}

function changedLineCount(patch?: string): number {
  if (!patch) return 0;
  let count = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) count += 1;
    if (line.startsWith("-") && !line.startsWith("---")) count += 1;
  }
  return count;
}

function estimatedDiffHeight(patch: string | undefined, newContent: string | undefined, diffStyle: PierreDiffStyle, lineHeight: number): number {
  if (!patch) {
    const contentLines = (newContent ?? "").replace(/\n$/, "").split("\n").length;
    return DIFF_PADDING_PX + contentLines * lineHeight;
  }

  let rows = 0;
  let separators = 0;
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  const flushChanges = () => {
    rows += diffStyle === "split" ? Math.max(additions, deletions) : additions + deletions;
    additions = 0;
    deletions = 0;
  };
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff ")) inHunk = false;
    else if (line.startsWith("@@")) {
      flushChanges();
      if (!/^@@ -[01][, ]/.test(line)) separators += 1;
      inHunk = true;
    } else if (!inHunk) continue;
    else if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
    else if (line.startsWith(" ")) {
      flushChanges();
      rows += 1;
    }
  }
  flushChanges();
  return DIFF_PADDING_PX + rows * lineHeight + separators * DIFF_HUNK_SEPARATOR_PX;
}

function useIdleMount(defer: boolean): boolean {
  const [ready, setReady] = useState(!defer);

  useEffect(() => {
    if (!defer || ready) {
      return;
    }

    if (typeof window.requestIdleCallback === "function") {
      const handle = window.requestIdleCallback(() => setReady(true), { timeout: 500 });
      return () => window.cancelIdleCallback(handle);
    }

    const handle = window.setTimeout(() => setReady(true), 50);
    return () => window.clearTimeout(handle);
  }, [defer, ready]);

  return ready;
}

export function PierreDiffView({
  patch,
  fileName,
  oldContent,
  newContent,
  diffStyle = "unified",
  lineDiffType = "none",
}: {
  patch?: string;
  fileName?: string;
  oldContent?: string | null;
  newContent?: string;
  diffStyle?: PierreDiffStyle;
  lineDiffType?: PierreLineDiffType;
}) {
  const { lineHeight } = useCodeText();
  const changes = changedLineCount(patch);
  const requiresOptIn = changes > MAX_AUTO_RENDERED_CHANGED_LINES;
  const [optedIn, setOptedIn] = useState(false);
  const idleReady = useIdleMount(changes > DEFERRED_RENDER_CHANGED_LINES && !requiresOptIn);

  if (requiresOptIn && !optedIn) {
    return (
      <div className="border border-border/60 bg-muted/20 px-4 py-5 text-center">
        <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-muted-foreground">Large diff</p>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          This change has {changes.toLocaleString()} changed lines. Rendering it may briefly slow this thread.
        </p>
        <button
          type="button"
          onClick={() => setOptedIn(true)}
          className="mt-3 inline-flex items-center rounded-sm border border-border bg-background px-3 py-1.5 font-mono text-[10px] font-medium uppercase tracking-[0.16em] text-foreground transition-colors hover:bg-muted"
        >
          Show diff
        </button>
      </div>
    );
  }

  if (!requiresOptIn && !idleReady) {
    return (
      <div className="border border-border/60 bg-muted/20 px-4 py-5 text-center">
        <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-muted-foreground">
          Preparing diff ({changes.toLocaleString()} changed lines)…
        </p>
      </div>
    );
  }

  return (
    <Suspense
      fallback={
        <div
          aria-hidden="true"
          className="max-h-[min(65vh,620px)] bg-background"
          style={{ height: estimatedDiffHeight(patch, newContent, diffStyle, lineHeight) }}
        />
      }
    >
      <LazyPierreDiffRenderer
        patch={patch}
        fileName={fileName}
        oldContent={oldContent}
        newContent={newContent}
        diffStyle={diffStyle}
        lineDiffType={lineDiffType}
      />
    </Suspense>
  );
}
