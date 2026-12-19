import { api } from "@autopr/backend/convex/_generated/api";
import type { GitChangedFile } from "@autopr/backend/convex/lib/gitStatus";
import { hasFinalToolState } from "@autopr/shared/assistant-parts";
import { toolSlugFromPart } from "@autopr/shared/tool-parts";
import { createThreadDiffExtractor, type ThreadDiffEntry, type ThreadDiffScope } from "@autopr/shared/thread-diff";
import type { UIMessage } from "ai";
import { useQuery as useConvexQuery } from "convex/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { usePierreDiffPreferences } from "#/components/ai-elements/pierre-diff-view";
import type { ThreadPullRequestLink } from "#/components/thread/thread-diff-panel";
import { repositoryPullRequestNumber } from "#/lib/pull-request-link";
import {
  repoRelativePath,
  type ThreadChangedFile,
  type ThreadChangedFileSummary,
  type ThreadDiffDeepLink,
} from "#/lib/thread-diff";
import { fetchThreadGitFileDiff } from "#/lib/thread-git-diff";
import { useThreadDiff } from "#/lib/thread-git-status-query";

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "list_files",
  "process_logs",
  "thread_read",
  "crew_list",
  "crew_read",
  "crew_diff",
  "subagent_diff",
]);

function countFinishedFileToolCalls(message: UIMessage) {
  if (message.role !== "assistant") return 0;
  return message.parts.filter((part) =>
    hasFinalToolState(part)
    && !READ_ONLY_TOOLS.has(toolSlugFromPart(part.type, "toolName" in part ? part.toolName : undefined))).length;
}

export function latestFileToolCallKey(messages: readonly UIMessage[]) {
  for (const message of [...messages].reverse()) {
    const count = countFinishedFileToolCalls(message);
    if (count > 0) return `${message.id}:${count}`;
  }
  return "none";
}

function useWorkspaceDiffSelection({
  projectId,
  threadId,
  messages,
  setDiffScope,
  onDiffPanelOpenChange,
}: {
  projectId: string;
  threadId: string;
  messages: UIMessage[];
  setDiffScope: (scope: ThreadDiffScope) => void;
  onDiffPanelOpenChange: (open: boolean) => void;
}) {
  const changedFileRequestRef = useRef(0);
  const workspaceDiffRequestRef = useRef(0);
  const [workspaceDiffEntries, setWorkspaceDiffEntries] = useState<ThreadDiffEntry[]>([]);
  const [workspaceDiffLoadingFile, setWorkspaceDiffLoadingFile] = useState<string>();
  const [workspaceDiffError, setWorkspaceDiffError] = useState<Error>();
  const [selectedDiffLink, setSelectedDiffLink] = useState<ThreadDiffDeepLink | undefined>();

  const openChangedFile = useCallback((file: ThreadChangedFile) => {
    changedFileRequestRef.current += 1;
    setSelectedDiffLink({
      entryId: file.entry.id,
      file: file.entry.file,
      requestId: changedFileRequestRef.current,
    });
    setDiffScope({ kind: "branch" });
    onDiffPanelOpenChange(true);
  }, [onDiffPanelOpenChange, setDiffScope]);
  const handleSelectChangedFile = useCallback(async (file: ThreadChangedFileSummary) => {
    if (file.changedFile) {
      workspaceDiffRequestRef.current += 1;
      setWorkspaceDiffLoadingFile(undefined);
      openChangedFile(file.changedFile);
      return;
    }

    const requestId = workspaceDiffRequestRef.current + 1;
    workspaceDiffRequestRef.current = requestId;
    setWorkspaceDiffLoadingFile(file.file);
    setWorkspaceDiffError(undefined);

    try {
      const diff = await fetchThreadGitFileDiff({ projectId, threadId, file: file.file });
      if (workspaceDiffRequestRef.current !== requestId) return;

      const latestAssistantMessage = messages.findLast((message) => message.role === "assistant");
      const entry: ThreadDiffEntry = {
        id: `workspace:${diff.file}`,
        messageId: latestAssistantMessage?.id ?? "workspace",
        file: diff.file,
        patch: diff.patch,
        additions: file.additions,
        deletions: file.deletions,
        status: diff.status,
      };

      setWorkspaceDiffEntries((current) => [
        ...current.filter((candidate) => candidate.id !== entry.id),
        entry,
      ]);
      openChangedFile({ entry, additions: file.additions, deletions: file.deletions });
    } catch (diffError) {
      if (workspaceDiffRequestRef.current !== requestId) return;
      setWorkspaceDiffError(diffError instanceof Error
        ? diffError
        : new Error("Could not open the file diff."));
    } finally {
      if (workspaceDiffRequestRef.current === requestId) {
        setWorkspaceDiffLoadingFile(undefined);
      }
    }
  }, [messages, openChangedFile, projectId, threadId]);

  return {
    workspaceDiffEntries,
    workspaceDiffLoadingFile,
    workspaceDiffError,
    selectedDiffLink,
    handleSelectChangedFile,
  };
}

export function threadDiffCount({
  diffScope,
  scopedDiffEntries,
  diffEntries,
  workspaceChangedFiles,
  worktreePath,
}: {
  diffScope: ThreadDiffScope;
  scopedDiffEntries: readonly ThreadDiffEntry[] | undefined;
  diffEntries: readonly ThreadDiffEntry[];
  workspaceChangedFiles?: readonly Pick<GitChangedFile, "path">[];
  worktreePath?: string;
}) {
  if (scopedDiffEntries !== undefined || diffScope.kind !== "branch") {
    return diffEntries.length;
  }
  const files = new Set<string>();
  for (const entry of diffEntries) {
    files.add(repoRelativePath(entry.file, worktreePath));
  }
  const absolutePaths = worktreePath ? [] : [...files].filter((path) => path.startsWith("/"));
  for (const file of workspaceChangedFiles ?? []) {
    const path = repoRelativePath(file.path, worktreePath);
    if (files.has(path)) continue;
    if (absolutePaths.some((existing) => existing.endsWith(`/${path}`))) continue;
    files.add(path);
  }
  return files.size;
}

export function useThreadChatDiff({
  projectId,
  threadId,
  messages,
  worktreePath,
  gitStatusInvalidatedAt,
  workspaceChangedFiles,
  diffEnabled,
  diffPanelOpen,
  onDiffPanelOpenChange,
  onDiffCountChange,
}: {
  projectId: string;
  threadId: string;
  messages: UIMessage[];
  worktreePath?: string;
  gitStatusInvalidatedAt?: number;
  workspaceChangedFiles?: readonly Pick<GitChangedFile, "path">[];
  diffEnabled: boolean;
  diffPanelOpen: boolean;
  onDiffPanelOpenChange: (open: boolean) => void;
  onDiffCountChange: (count: number, estimated: boolean) => void;
}) {
  const extractThreadDiffEntries = useMemo(createThreadDiffExtractor, [threadId]);
  const persistedDiffEntries = useMemo(() => extractThreadDiffEntries(messages).map((entry) => ({
    ...entry,
    file: repoRelativePath(entry.file, worktreePath),
  })), [extractThreadDiffEntries, messages, worktreePath]);
  const [diffScopeState, setDiffScopeState] = useState<{ threadId: string; scope: ThreadDiffScope }>();
  const diffScope: ThreadDiffScope = diffScopeState?.threadId === threadId ? diffScopeState.scope : { kind: "branch" };
  const setDiffScope = useCallback((scope: ThreadDiffScope) => setDiffScopeState({ threadId, scope }), [threadId]);
  const workspaceDiff = useWorkspaceDiffSelection({ projectId, threadId, messages, setDiffScope, onDiffPanelOpenChange });
  const { workspaceDiffEntries } = workspaceDiff;
  const { autoRefresh: diffAutoRefresh } = usePierreDiffPreferences();
  const latestFileToolCall = useMemo(() => latestFileToolCallKey(messages), [messages]);
  const workspaceChangeKey = `${gitStatusInvalidatedAt ?? 0}:${latestFileToolCall}`;
  const threadDiff = useThreadDiff({
    projectId,
    threadId,
    scope: diffScope,
    enabled: diffEnabled && diffPanelOpen,
    watching: diffPanelOpen,
    autoRefresh: diffAutoRefresh,
    changeKey: workspaceChangeKey,
  });
  const toolDiffEntries = useMemo(() => [
    ...persistedDiffEntries,
    ...workspaceDiffEntries.filter((workspaceEntry) =>
      !persistedDiffEntries.some((entry) => entry.file === workspaceEntry.file)
    ),
  ], [persistedDiffEntries, workspaceDiffEntries]);
  const scopedDiffEntries = threadDiff.diff?.entries;
  const diffEntries = useMemo(() => {
    if (diffScope.kind !== "branch") return scopedDiffEntries ?? [];
    const branchEntries = scopedDiffEntries ?? [];
    const branchFiles = new Set(branchEntries.map((entry) => entry.file));
    return [...branchEntries, ...toolDiffEntries.filter((toolEntry) => !branchFiles.has(toolEntry.file))];
  }, [diffScope.kind, scopedDiffEntries, toolDiffEntries]);
  const diffCount = useMemo(
    () => threadDiffCount({ diffScope, scopedDiffEntries, diffEntries, workspaceChangedFiles, worktreePath }),
    [diffEntries, diffScope, scopedDiffEntries, workspaceChangedFiles, worktreePath],
  );

  const estimated = diffScope.kind === "branch" && (scopedDiffEntries === undefined || threadDiff.outdated);
  useEffect(() => {
    onDiffCountChange(diffCount, estimated);
  }, [diffCount, estimated, onDiffCountChange]);

  return {
    ...workspaceDiff,
    threadDiff,
    diffScope,
    setDiffScope,
    toolDiffEntries,
    diffEntries,
    workspaceChangeKey,
  };
}

export function usePullRequestLinkHandler({
  projectId,
  threadId,
  sideThread,
  onDiffPanelOpenChange,
}: {
  projectId: string;
  threadId: string;
  sideThread: boolean;
  onDiffPanelOpenChange: (open: boolean) => void;
}) {
  const [pullRequestLinkState, setPullRequestLink] = useState<ThreadPullRequestLink & { threadId: string }>();
  const pullRequestLink = pullRequestLinkState?.threadId === threadId ? pullRequestLinkState : undefined;
  const project = useConvexQuery(api.projects.get, sideThread ? "skip" : { projectId });
  const openMarkdownLink = useCallback((href: string) => {
    if (!project || window.matchMedia("(max-width: 1023px)").matches) return false;
    const number = repositoryPullRequestNumber(href, { owner: project.repoOwner, name: project.repoName });
    if (number === undefined) return false;
    setPullRequestLink({ number, requestId: Date.now(), threadId });
    onDiffPanelOpenChange(true);
    return true;
  }, [onDiffPanelOpenChange, project, threadId]);

  return { pullRequestLink, openMarkdownLink };
}
