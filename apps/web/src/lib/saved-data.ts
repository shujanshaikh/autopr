import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { isAutopilotWakeMetadata } from "@autopr/backend/convex/lib/autopilot";
import type { GitChangedFile } from "@autopr/backend/convex/lib/gitStatus";
import type { ProjectListRow } from "@autopr/backend/convex/lib/projectListRow";
import type { ThreadListRow } from "@autopr/backend/convex/lib/threadListRow";
import type { UserPreferences } from "@autopr/backend/convex/lib/userPreferences";
import {
  getAssistantRunCost,
  getAssistantRunUsage,
  latestContextUsage,
  readAssistantRunMetadata,
} from "@autopr/shared/assistant-message-metadata";
import { COMPACTION_PART } from "@autopr/shared/assistant-parts";
import { pilotMessageOf } from "@autopr/shared/pilot";
import { isPromptAttachment } from "@autopr/shared/prompt-file-part";
import { subagentMessageOf } from "@autopr/shared/subagent";
import { extractThreadDiffEntries, type ThreadDiffEntry } from "@autopr/shared/thread-diff";
import { getToolName, isToolUIPart } from "@autopr/shared/ui-message-parts";
import type { UIMessage } from "ai";
import { createContext, startTransition, useContext, useEffect, useState, useSyncExternalStore } from "react";

import { SavedDataStore, threadRecordKey } from "#/lib/saved-data-store";
import { resolveThreadBranchLabel } from "#/lib/thread-git-status-query";
import { changedFilesForMessage, mergeChangedFilesWithWorkspace, repoRelativePath } from "#/lib/thread-diff";

const MAX_LIST_ROWS = 500;
const MAX_THREAD_MESSAGES = 10;
const MAX_THREAD_CHARS = 128 * 1_024;

export const savedData = new SavedDataStore(import.meta.url);

type Part = UIMessage["parts"][number];
type SavedChange = Pick<ThreadDiffEntry, "file" | "additions" | "deletions">;
type SavedMessage = UIMessage & { changes: SavedChange[] };
export type SavedThread = { thread: SavedThreadFields; messages: SavedMessage[]; more: boolean };

export const savedProjects = (projects: readonly ProjectListRow[]) => projects.slice(0, MAX_LIST_ROWS).map((project): ProjectListRow => ({
  projectId: project.projectId,
  repoFullName: project.repoFullName,
  repoOwner: project.repoOwner,
  repoName: project.repoName,
  repoBranch: project.repoBranch,
  defaultBranch: project.defaultBranch,
  currentBranch: project.currentBranch,
  agentSettings: project.agentSettings && {
    subAgentsEnabled: project.agentSettings.subAgentsEnabled,
    model: project.agentSettings.model && {
      provider: project.agentSettings.model.provider,
      modelId: project.agentSettings.model.modelId,
      reasoningEffort: project.agentSettings.model.reasoningEffort,
    },
  },
  updatedAt: project.updatedAt,
  lastOpenedAt: project.lastOpenedAt,
}));

export const savedThreadRows = (threads: readonly ThreadListRow[]) => threads.slice(0, MAX_LIST_ROWS).map((thread): ThreadListRow => ({
  threadId: thread.threadId,
  projectId: thread.projectId,
  title: thread.title,
  createdAt: thread.createdAt,
  updatedAt: thread.updatedAt,
  run: undefined,
  activity: thread.activity === "working" ? "idle" : thread.activity,
  pullRequestSignal: thread.pullRequestSignal,
  pinnedAt: thread.pinnedAt,
  unreadAt: thread.unreadAt,
  snoozedUntil: thread.snoozedUntil,
  settledOverride: thread.settledOverride,
  agentProvider: thread.agentProvider,
  baseBranch: thread.baseBranch,
  featureBranch: thread.featureBranch,
  worktreeStatus: thread.worktreeStatus,
  pullRequest: thread.pullRequest && {
    number: thread.pullRequest.number,
    url: thread.pullRequest.url,
    imported: thread.pullRequest.imported && {
      state: thread.pullRequest.imported.state,
      draft: thread.pullRequest.imported.draft,
    },
  },
  autopilot: undefined,
  pilot: thread.pilot && {
    face: thread.pilot.face,
    archivedAt: thread.pilot.archivedAt,
    needsYou: thread.pilot.needsYou,
    automaticTurns: thread.pilot.automaticTurns,
  },
  pilotThreadId: thread.pilotThreadId,
}));

export const savedPreferences = (settings: Partial<UserPreferences> | null) => ({
  sidebarPages: settings?.sidebarPages,
  sidebarPagesAtTop: settings?.sidebarPagesAtTop,
  scrollMessagesToTop: settings?.scrollMessagesToTop,
});

type SavedThreadFields = ReturnType<typeof savedThreadFields>;

const savedThreadFields = (thread: Doc<"threads">) => ({
  projectId: thread.projectId,
  title: thread.title,
  featureBranch: thread.featureBranch,
  branchLabel: resolveThreadBranchLabel({
    status: thread.gitStatus,
    expectedBranch: thread.featureBranch,
    invalidatedAt: thread.gitStatusInvalidatedAt,
  }),
  agentProvider: thread.agentProvider,
  agentModel: thread.agentModel,
  agentReasoningEffort: thread.agentReasoningEffort,
  pilot: thread.pilot && { face: thread.pilot.face, needsYou: thread.pilot.needsYou },
  pilotThreadId: thread.pilotThreadId,
  forkedFrom: thread.forkedFrom && { threadId: thread.forkedFrom.threadId, messageId: thread.forkedFrom.messageId },
});

function savedText(text: string) {
  const addedByApp = text.search(/(?:^|\n)<(?:code_context path=|review-feedback-)/);
  return addedByApp === -1 ? text : `${text.slice(0, addedByApp).trimEnd()}\n\n…`.trimStart();
}

function savedPart(part: Part): Part[] {
  if (part.type === "text") return [{ type: "text", text: savedText(part.text) }];
  if (part.type === "reasoning") return [{ type: "reasoning", text: "" }];
  if (part.type === "step-start") return [{ type: "step-start" }];
  if (part.type === COMPACTION_PART) return [{ type: COMPACTION_PART, data: {} }];
  if (part.type === "file" && isPromptAttachment(part.mediaType)) {
    return [{ type: "file", mediaType: part.mediaType, filename: part.filename, url: "" }];
  }
  if (isToolUIPart(part)) {
    return [{
      type: "dynamic-tool",
      toolName: getToolName(part),
      toolCallId: part.toolCallId,
      state: "output-available",
      input: undefined,
      output: undefined,
    }];
  }
  return [];
}

function savedMetadata(metadata: unknown) {
  const usage = getAssistantRunUsage(metadata);
  const context = latestContextUsage([{ metadata }]);
  return {
    run: readAssistantRunMetadata(metadata) ?? undefined,
    usage: usage ? { ...usage, cost: getAssistantRunCost(metadata) ?? undefined } : undefined,
    contextUsage: context && { totalTokens: context.tokens, limit: context.limit },
    pilot: pilotMessageOf(metadata),
    subagent: subagentMessageOf(metadata),
    ...(isAutopilotWakeMetadata(metadata) ? { autopilot: true } : {}),
  };
}

export function savedThread(
  thread: Doc<"threads">,
  messages: readonly UIMessage[],
  workspaceFiles: GitChangedFile[],
  more = false,
): SavedThread | undefined {
  const latest = messages.slice(-MAX_THREAD_MESSAGES);
  const latestReplyId = latest.findLast(({ role }) => role === "assistant")?.id;
  const entries = extractThreadDiffEntries(latest)
    .map((entry) => ({ ...entry, file: repoRelativePath(entry.file, thread.worktreePath) }));
  const kept: SavedMessage[] = [];
  let chars = 0;
  for (const { id, role, parts, metadata } of latest.toReversed()) {
    const message = {
      id,
      role,
      parts: parts.filter(Boolean).flatMap(savedPart),
      metadata: savedMetadata(metadata),
      changes: mergeChangedFilesWithWorkspace(changedFilesForMessage(entries, id), id === latestReplyId ? workspaceFiles : [])
        .map(({ file, additions, deletions }) => ({ file, additions, deletions })),
    };
    chars += JSON.stringify(message).length;
    if (chars > MAX_THREAD_CHARS) break;
    kept.unshift(message);
  }
  if (kept.length === 0) return undefined;
  return { thread: savedThreadFields(thread), messages: kept, more: more || kept.length < messages.length };
}

export function withSavedMessages(
  saved: readonly SavedMessage[] | undefined,
  messages: UIMessage[],
  liveHistory: UIMessage[] | undefined,
) {
  const shownIds = new Set(messages.map(({ id }) => id));
  const historyIds = liveHistory && new Set(liveHistory.map(({ id }) => id));
  const newestSaved = saved?.at(-1);
  const connected = newestSaved !== undefined && (messages.length === 0 || shownIds.has(newestSaved.id));
  const missing = connected ? saved?.filter(({ id }) => !shownIds.has(id) && (historyIds?.has(id) ?? true)) ?? [] : [];
  return { saved: missing, messages: missing.length === 0 ? messages : [...missing, ...messages] };
}

export const savedChanges = (messages: readonly SavedMessage[]) => messages.flatMap(({ id, changes }) =>
  changes.map((change): ThreadDiffEntry => ({ ...change, id: `${id}:${change.file}`, messageId: id, patch: "", status: "modified" })));

const PAGE_SHOWN = 1;
const THREAD_LIST_SHOWN = 2;

export const SavedDataShown = createContext(0);

export function useSavedDataAfterFrame(frameShown: boolean) {
  const confirmed = useSyncExternalStore(savedData.subscribe, savedData.confirmed, () => false);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (!frameShown || !confirmed || shown === THREAD_LIST_SHOWN) return;
    let timer: ReturnType<typeof setTimeout>;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => startTransition(() => setShown(shown + 1)));
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [confirmed, frameShown, shown]);
  return shown;
}

function useSaved(key: string | undefined): unknown {
  const wanted = useContext(SavedDataShown) >= (key === "threads" ? THREAD_LIST_SHOWN : PAGE_SHOWN) ? key : undefined;
  return useSyncExternalStore(
    savedData.subscribe,
    () => wanted === undefined ? undefined : savedData.read(wanted),
    () => undefined,
  );
}

export function useLiveOrSaved<Live, Saved>(key: string, live: Live | undefined, pick: (live: Live) => Saved) {
  const saved = useSaved(live === undefined ? key : undefined) as Saved | undefined;
  useEffect(() => {
    if (live !== undefined) savedData.save(key, () => pick(live));
  }, [key, live, pick]);
  return live ?? saved;
}

export function useSavedThread(threadId: string, live: object | null | undefined) {
  const saved = useSaved(live === null ? undefined : threadRecordKey(threadId)) as SavedThread | undefined;
  const [onScreen, setOnScreen] = useState(false);
  const shown = live === undefined || onScreen ? saved : undefined;
  if (shown && !onScreen) setOnScreen(true);
  return shown;
}

export function useSaveThread(
  threadId: string,
  thread: Doc<"threads"> | null | undefined,
  messages: UIMessage[] | undefined,
  more: boolean,
) {
  useEffect(() => {
    if (thread === null) savedData.remove(threadRecordKey(threadId));
    if (!thread || !messages || thread.run || thread.parentThreadId || thread.subagent) return;
    savedData.save(threadRecordKey(threadId), () => savedThread(
      thread,
      messages,
      thread.gitStatus?.hasWorkingTreeChanges ? thread.gitStatus.changedFiles : [],
      more,
    ));
  }, [messages, more, thread, threadId]);
}
