import { Button } from "@autopr/ui/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import { cn } from "@autopr/ui/lib/utils";
import { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from "@pierre/trees/react";
import { ChevronsDownUp, ChevronsUpDown, RefreshCw } from "lucide-react";
import { useTheme } from "next-themes";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import { useReadThreadDirectory, useThreadFiles } from "#/lib/thread-files-query";
import type { ThreadFiles } from "#/lib/thread-files-server";
import { useLatestRef } from "#/lib/use-latest-ref";
import { ThreadDiffErrorState } from "./thread-diff-panel-states";
import { ThreadFileView } from "./thread-file-view";

const TREE_CSS = `
  :host {
    --trees-bg-override: transparent;
    --trees-fg-override: color-mix(in srgb, var(--foreground) 88%, transparent);
    --trees-fg-muted-override: var(--muted-foreground);
    --trees-font-family-override: var(--font-sans);
    --trees-bg-muted-override: color-mix(in srgb, var(--foreground) 4%, transparent);
    --trees-selected-bg-override: color-mix(in srgb, var(--foreground) 8%, transparent);
    --trees-selected-fg-override: var(--foreground);
    --trees-focus-ring-color-override: var(--cohere-form-focus);
    --trees-selected-focused-border-color-override: transparent;
    --trees-status-ignored-override: color-mix(in srgb, var(--muted-foreground) 70%, transparent);
  }
`;

function directoriesOf(files: readonly string[]) {
  const directories = new Set<string>();
  for (const path of files) {
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      const directory = path.slice(0, slash + 1);
      if (directories.has(directory)) break;
      directories.add(directory);
    }
  }
  return [...directories];
}

function ToolbarButton({ label, disabled, busy, onClick, children }: {
  label: string;
  disabled?: boolean;
  busy?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={label}
            aria-busy={busy}
            disabled={disabled}
            onClick={onClick}
            className="size-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground disabled:opacity-40"
          >
            {children}
          </Button>
        }
      />
      <TooltipContent side="bottom" sideOffset={8}>{label}</TooltipContent>
    </Tooltip>
  );
}

function ThreadFileTree({ projectId, threadId, files, refreshing, openPath, onOpenPath, onRefresh }: {
  projectId: string;
  threadId: string;
  files: ThreadFiles;
  refreshing: boolean;
  openPath?: string;
  onOpenPath: (path: string) => void;
  onRefresh: () => void;
}) {
  const { resolvedTheme } = useTheme();
  const { read: readDirectory, forget: forgetDirectories } = useReadThreadDirectory(projectId, threadId);
  const [query, setQuery] = useState("");
  const [refreshes, setRefreshes] = useState(0);
  const onOpenPathRef = useLatestRef(onOpenPath);
  const { model } = useFileTree({
    paths: [],
    density: "default",
    itemHeight: 28,
    icons: "standard",
    stickyFolders: true,
    flattenEmptyDirectories: true,
    fileTreeSearchMode: "hide-non-matches",
    onSelectionChange: (paths) => {
      const path = paths.at(-1);
      if (path && !path.endsWith("/")) onOpenPathRef.current(path);
    },
    unsafeCSS: TREE_CSS,
  });

  useEffect(() => {
    const connection = model.loadOnExpand(async (directory) => {
      const { paths } = await readDirectory(directory);
      return { paths, unloadedDirectories: paths.filter((path) => path.endsWith("/")) };
    });
    return () => connection.dispose();
  }, [model, readDirectory]);

  useEffect(() => {
    model.resetPaths([...files.files, ...files.unloadedDirectories], {
      unloadedDirectories: files.unloadedDirectories,
      initialExpandedPaths: model.getExpandedPaths(),
    });
    model.setGitStatus([
      ...files.ignored.map((path) => ({ path, status: "ignored" as const })),
      ...files.changes,
    ]);
  }, [files, model, refreshes]);

  useEffect(() => {
    for (const path of model.getSelectedPaths()) {
      if (path !== openPath) model.getItem(path)?.deselect();
    }
  }, [model, openPath]);

  const directories = useMemo(() => directoriesOf(files.files), [files.files]);
  const allExpanded = useFileTreeSelector(model, (current) => {
    const expanded = new Set(current.getExpandedPaths());
    return directories.length > 0 && directories.every((directory) => expanded.has(directory));
  });
  const search = useFileTreeSearch(model);
  const searching = query.trim().length > 0;
  const noMatches = searching && search.matchingPaths.length === 0;

  const changeQuery = (value: string) => {
    setQuery(value);
    if (value.trim()) search.setValue(value);
    else search.close();
  };
  const refresh = () => {
    forgetDirectories();
    setRefreshes((count) => count + 1);
    onRefresh();
  };

  return (
    <>
      <div className="flex h-10 shrink-0 items-center gap-1 px-2">
        <ToolbarButton label={refreshing ? "Refreshing files" : "Refresh files"} disabled={refreshing} busy={refreshing} onClick={refresh}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
        </ToolbarButton>
        <input
          type="text"
          role="searchbox"
          aria-label="Search files"
          placeholder="Search files"
          spellCheck={false}
          value={query}
          onChange={(event) => changeQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing || !query) return;
            event.preventDefault();
            event.stopPropagation();
            changeQuery("");
          }}
          className="h-7 min-w-0 flex-1 bg-transparent px-1.5 text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
        />
        <ToolbarButton
          label={allExpanded ? "Collapse all folders" : "Expand all folders"}
          disabled={searching || directories.length === 0}
          onClick={() => model.setExpandedPaths(allExpanded ? [] : directories)}
        >
          {allExpanded
            ? <ChevronsDownUp className="size-3.5" aria-hidden="true" />
            : <ChevronsUpDown className="size-3.5" aria-hidden="true" />}
        </ToolbarButton>
      </div>
      {files.truncated ? (
        <p className="shrink-0 px-4 pb-1.5 text-xs text-muted-foreground">
          This project is very large, so only the first {files.files.length.toLocaleString("en-US")} files are listed.
        </p>
      ) : null}
      {noMatches ? <p role="status" className="px-4 py-3 text-[13px] text-muted-foreground">No matching files.</p> : null}
      <FileTree
        model={model}
        aria-label="Project files"
        className={cn("min-h-0 flex-1 overflow-hidden", noMatches && "hidden")}
        style={{ colorScheme: resolvedTheme === "light" ? "light" : "dark" }}
      />
    </>
  );
}

export function ThreadFilesView({ projectId, threadId, active, changeKey }: {
  projectId: string;
  threadId: string;
  active: boolean;
  changeKey: string;
}) {
  const files = useThreadFiles({ projectId, threadId, active, changeKey });
  const [openPath, setOpenPath] = useState<string>();

  if (!files.data) {
    return files.error
      ? <ThreadDiffErrorState title="Could not read the files" message={files.error.message} onRetry={files.refresh} />
      : <div role="status" className="grid flex-1 place-items-center text-xs text-muted-foreground">Reading files…</div>;
  }

  return (
    <div className="@container flex min-h-0 min-w-0 flex-1">
      <section
        aria-label="File tree"
        className={cn(
          "min-h-0 min-w-0 flex-col",
          openPath ? "hidden w-64 shrink-0 border-r border-border/70 @2xl:flex" : "flex flex-1",
        )}
      >
        <ThreadFileTree
          projectId={projectId}
          threadId={threadId}
          files={files.data}
          refreshing={files.refreshing}
          openPath={openPath}
          onOpenPath={setOpenPath}
          onRefresh={files.refresh}
        />
      </section>
      {openPath ? (
        <ThreadFileView
          key={openPath}
          projectId={projectId}
          threadId={threadId}
          active={active}
          changeKey={changeKey}
          path={openPath}
          onClose={() => setOpenPath(undefined)}
        />
      ) : null}
    </div>
  );
}
