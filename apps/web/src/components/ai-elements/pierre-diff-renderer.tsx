import { DEFAULT_THEMES, type FileDiffOptions, type ThemeTypes } from "@pierre/diffs";
import { MultiFileDiff, PatchDiff, Virtualizer, WorkerPoolContext, type FileContents } from "@pierre/diffs/react";
import { getOrCreateWorkerPoolSingleton, terminateWorkerPoolSingleton } from "@pierre/diffs/worker";
import { useTheme } from "next-themes";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import {
  registerPierreDiffWorkerPoolTermination,
  usePierreDiffPreferences,
  type PierreDiffStyle,
  type PierreLineDiffType,
} from "./pierre-diff-view";

const DIFF_WORKER_POOL_OPTIONS = {
  workerFactory: () =>
    new Worker(new URL("@pierre/diffs/worker/worker.js", import.meta.url), {
      type: "module",
    }),
  poolSize: 2,
};

const DIFF_HIGHLIGHTER_OPTIONS = {
  langs: ["text", "ts", "tsx", "js", "jsx", "json", "md", "css", "html", "bash", "python", "go", "rust"],
  theme: DEFAULT_THEMES,
  preferredHighlighter: "shiki-js" as const,
  lineDiffType: "none" as const,
  maxLineDiffLength: 1000,
  tokenizeMaxLineLength: 1000,
};

registerPierreDiffWorkerPoolTermination(terminateWorkerPoolSingleton);

export function PierreDiffWorkerPool({ children }: { children: ReactNode }) {
  const { lineDiffType } = usePierreDiffPreferences();
  const [workerPool] = useState(() =>
    typeof window === "undefined"
      ? undefined
      : getOrCreateWorkerPoolSingleton({ poolOptions: DIFF_WORKER_POOL_OPTIONS, highlighterOptions: DIFF_HIGHLIGHTER_OPTIONS }),
  );

  useEffect(() => {
    void workerPool?.setRenderOptions({ lineDiffType });
  }, [lineDiffType, workerPool]);

  return <WorkerPoolContext.Provider value={workerPool}>{children}</WorkerPoolContext.Provider>;
}

export function PierreDiffRenderer({
  patch,
  fileName,
  oldContent,
  newContent,
  diffStyle,
  lineDiffType,
}: {
  patch?: string;
  fileName?: string;
  oldContent?: string | null;
  newContent?: string;
  diffStyle: PierreDiffStyle;
  lineDiffType: PierreLineDiffType;
}) {
  const { resolvedTheme } = useTheme();
  const themeType: ThemeTypes = resolvedTheme === "light" ? "light" : "dark";

  const diffOptions = useMemo<FileDiffOptions<undefined, undefined>>(
    () => ({
      theme: DEFAULT_THEMES,
      themeType,
      disableLineNumbers: false,
      overflow: "wrap",
      diffStyle,
      diffIndicators: "bars",
      lineHoverHighlight: "both",
      enableLineSelection: false,
      enableGutterUtility: false,
      disableBackground: false,
      expansionLineCount: 20,
      hunkSeparators: "line-info-basic",
      lineDiffType,
      maxLineDiffLength: 1000,
      tokenizeMaxLineLength: 1000,
      disableFileHeader: true,
    }),
    [diffStyle, lineDiffType, themeType],
  );

  const before = {
    name: fileName ?? "before.txt",
    contents: oldContent ?? "",
  } satisfies FileContents;
  const after = {
    name: fileName ?? "after.txt",
    contents: newContent ?? "",
  } satisfies FileContents;

  return (
    <PierreDiffWorkerPool>
      <Virtualizer
        className="pierre-diff-virtualizer minimal-scrollbar max-h-[min(65vh,620px)] min-h-0 overflow-auto overscroll-contain bg-background [contain:layout_paint_style] [overflow-anchor:none] [will-change:scroll-position]"
        contentClassName="min-w-0"
      >
        <div className="pierre-diff-view min-w-0">
          {patch ? (
            <PatchDiff patch={patch} options={diffOptions} />
          ) : (
            <MultiFileDiff oldFile={before} newFile={after} options={diffOptions} />
          )}
        </div>
      </Virtualizer>
    </PierreDiffWorkerPool>
  );
}
