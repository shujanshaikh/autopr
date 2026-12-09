import { createContext, lazy, Suspense, use, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

const DEFERRED_RENDER_CHANGED_LINES = 500;
const MAX_AUTO_RENDERED_CHANGED_LINES = 5_000;
const DIFF_PREFERENCES_STORAGE_KEY = "autopr.diff.preferences.v1";
const DIFF_LINE_HEIGHT_PX = 19;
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

type PierreDiffPreferences = PierreDiffPreferenceState & {
  similarChanges: boolean;
  setDiffStyle: (style: PierreDiffStyle) => void;
  setSimilarChanges: (enabled: boolean) => void;
  setWordWrap: (enabled: boolean) => void;
  setAutoRefresh: (enabled: boolean) => void;
};

const DEFAULT_DIFF_PREFERENCES: PierreDiffPreferenceState = {
  diffStyle: "unified",
  lineDiffType: "none",
  wordWrap: true,
  autoRefresh: true,
};

const PierreDiffPreferencesContext = createContext<PierreDiffPreferences | undefined>(undefined);

function readStoredDiffPreferences(): PierreDiffPreferenceState {
  if (typeof window === "undefined") {
    return DEFAULT_DIFF_PREFERENCES;
  }

  try {
    const raw = window.localStorage.getItem(DIFF_PREFERENCES_STORAGE_KEY);
    if (!raw) {
      return DEFAULT_DIFF_PREFERENCES;
    }

    const stored = JSON.parse(raw) as Partial<PierreDiffPreferenceState>;
    return {
      diffStyle: stored.diffStyle === "split" ? "split" : "unified",
      lineDiffType: stored.lineDiffType === "word-alt" ? "word-alt" : "none",
      wordWrap: stored.wordWrap !== false,
      autoRefresh: stored.autoRefresh !== false,
    };
  } catch {
    return DEFAULT_DIFF_PREFERENCES;
  }
}

let loadedRenderer: typeof import("./pierre-diff-renderer") | undefined;

function loadPierreDiffRenderer() {
  return import("./pierre-diff-renderer").then((module) => (loadedRenderer = module));
}

const LazyPierreDiffRenderer = lazy(() =>
  loadPierreDiffRenderer().then((module) => ({ default: module.PierreDiffRenderer })),
);

export function PierreDiffWorkerPoolProvider({ children }: { children: ReactNode }) {
  const [preferences, setPreferences] = useState<PierreDiffPreferenceState>(readStoredDiffPreferences);

  useEffect(() => {
    try {
      window.localStorage.setItem(DIFF_PREFERENCES_STORAGE_KEY, JSON.stringify(preferences));
    } catch {
    }
  }, [preferences]);

  useEffect(() => () => loadedRenderer?.terminatePierreDiffWorkerPool(), []);

  const setDiffStyle = useCallback((diffStyle: PierreDiffStyle) => {
    setPreferences((current) => ({ ...current, diffStyle }));
  }, []);

  const setSimilarChanges = useCallback((enabled: boolean) => {
    setPreferences((current) => ({ ...current, lineDiffType: enabled ? "word-alt" : "none" }));
  }, []);

  const setWordWrap = useCallback((enabled: boolean) => {
    setPreferences((current) => ({ ...current, wordWrap: enabled }));
  }, []);

  const setAutoRefresh = useCallback((autoRefresh: boolean) => {
    setPreferences((current) => ({ ...current, autoRefresh }));
  }, []);

  const preferenceValue = useMemo<PierreDiffPreferences>(
    () => ({
      ...preferences,
      similarChanges: preferences.lineDiffType !== "none",
      setDiffStyle,
      setSimilarChanges,
      setWordWrap,
      setAutoRefresh,
    }),
    [preferences, setAutoRefresh, setDiffStyle, setSimilarChanges, setWordWrap],
  );

  return <PierreDiffPreferencesContext.Provider value={preferenceValue}>{children}</PierreDiffPreferencesContext.Provider>;
}

export function usePierreDiffPreferences(): PierreDiffPreferences {
  const preferences = use(PierreDiffPreferencesContext);
  if (!preferences) throw new Error("usePierreDiffPreferences requires PierreDiffWorkerPoolProvider.");
  return preferences;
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

function estimatedDiffHeight(patch: string | undefined, newContent: string | undefined, diffStyle: PierreDiffStyle): number {
  if (!patch) {
    const contentLines = (newContent ?? "").replace(/\n$/, "").split("\n").length;
    return DIFF_PADDING_PX + contentLines * DIFF_LINE_HEIGHT_PX;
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
  return DIFF_PADDING_PX + rows * DIFF_LINE_HEIGHT_PX + separators * DIFF_HUNK_SEPARATOR_PX;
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
          style={{ height: estimatedDiffHeight(patch, newContent, diffStyle) }}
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
