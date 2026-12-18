// @vitest-environment jsdom

import type { GitChangedFile } from "@autopr/backend/convex/lib/gitStatus";
import type { ThreadDiffEntry } from "@autopr/shared/thread-diff";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { UIMessage } from "ai";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  fetchJson: vi.fn(),
  autoRefresh: true,
}));

vi.mock("convex/react", () => ({ useQuery: () => undefined }));
vi.mock("#/components/ai-elements/pierre-diff-view", () => ({
  usePierreDiffPreferences: () => ({ autoRefresh: mocks.autoRefresh }),
}));
vi.mock("#/lib/fetch-json", () => ({
  fetchJson: mocks.fetchJson,
}));

import { latestFileToolCallKey, threadDiffCount, useThreadChatDiff } from "./use-thread-chat-diff";

const reply = (id: string, tools: string[]): UIMessage => ({
  id,
  role: "assistant",
  parts: tools.map((toolName, index) => ({
    type: "dynamic-tool",
    toolName,
    toolCallId: `${id}-${index}`,
    state: "output-available",
    input: {},
    output: "ok",
  })),
});

const editReply = (id: string, path: string): UIMessage => ({
  id,
  role: "assistant",
  parts: [{
    type: "dynamic-tool",
    toolName: "edit",
    toolCallId: `${id}-edit`,
    state: "output-available",
    input: { path },
    output: {
      content: "edited",
      details: {
        path,
        diff: {
          fileName: path,
          patch: `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
          status: "modified",
        },
      },
    },
  }],
});

const diffEntry = (file: string, id = `entry:${file}`): ThreadDiffEntry => ({
  id,
  messageId: "m1",
  file,
  patch: `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-a\n+b\n`,
  additions: 1,
  deletions: 1,
  status: "modified",
});

const changedFile = (path: string): GitChangedFile => ({
  path,
  indexStatus: " ",
  workingTreeStatus: "M",
  additions: 3,
  deletions: 1,
});

function createQueryWrapper() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
  return ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  mocks.autoRefresh = true;
});

describe("latestFileToolCallKey", () => {
  it("changes when a tool may have changed files, but not when older messages load", () => {
    const latest = reply("a2", ["read", "edit"]);
    const key = latestFileToolCallKey([latest]);

    expect(latestFileToolCallKey([reply("a1", ["bash", "edit"]), latest])).toBe(key);
    expect(latestFileToolCallKey([latest, reply("a3", ["read"])])).toBe(key);
    expect(latestFileToolCallKey([reply("a2", ["read", "edit", "bash"])])).not.toBe(key);
  });
});

describe("threadDiffCount", () => {
  it("deduplicates tool entries and workspace changed files before branchDiff loads", () => {
    expect(threadDiffCount({
      diffScope: { kind: "branch" },
      scopedDiffEntries: undefined,
      diffEntries: [diffEntry("/repo/src/a.ts", "m1:0"), diffEntry("/repo/src/a.ts", "m2:0")],
      workspaceChangedFiles: [changedFile("src/a.ts"), changedFile("src/b.ts")],
      worktreePath: "/repo",
    })).toBe(2);

    expect(threadDiffCount({
      diffScope: { kind: "branch" },
      scopedDiffEntries: undefined,
      diffEntries: [diffEntry("/workspace/src/a.ts", "m1:0")],
      workspaceChangedFiles: [changedFile("src/a.ts"), changedFile("src/c.ts")],
    })).toBe(2);
  });

  it("counts nested and root files with the same name separately", () => {
    expect(threadDiffCount({
      diffScope: { kind: "branch" },
      scopedDiffEntries: undefined,
      diffEntries: [diffEntry("/repo/src/index.ts", "m1:0")],
      workspaceChangedFiles: [changedFile("index.ts")],
      worktreePath: "/repo",
    })).toBe(2);
  });

  it("prefers cached scopedDiffEntries when available and skips workspace fallback on non-branch scopes", () => {
    const branchEntries = [diffEntry("src/a.ts"), diffEntry("src/b.ts"), diffEntry("src/c.ts")];
    expect(threadDiffCount({
      diffScope: { kind: "branch" },
      scopedDiffEntries: branchEntries,
      diffEntries: branchEntries,
      workspaceChangedFiles: [changedFile("src/a.ts")],
    })).toBe(3);

    expect(threadDiffCount({
      diffScope: { kind: "commit", sha: "abcdef1" },
      scopedDiffEntries: undefined,
      diffEntries: [],
      workspaceChangedFiles: [changedFile("src/a.ts"), changedFile("src/b.ts")],
    })).toBe(0);
  });
});

describe("useThreadChatDiff", () => {
  it("gates ?branchDiff=1 on diffPanelOpen, falls back to git status for the badge, and preserves cached data across close/reopen", async () => {
    const branchResponse = {
      hash: "hash-v1",
      files: [
        { file: "src/a.ts", patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n", patchOmitted: false, status: "modified" as const },
        { file: "src/b.ts", patch: "--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-old\n+new\n", patchOmitted: false, status: "modified" as const },
        { file: "src/committed.ts", patch: "--- /dev/null\n+++ b/src/committed.ts\n@@ -0,0 +1 @@\n+added\n", patchOmitted: false, status: "added" as const },
      ],
      commits: [{ sha: "abcdef1234567", subject: "Commit work", committedAt: 1_700_000_000_000 }],
      turns: [],
    };
    mocks.fetchJson.mockResolvedValue(branchResponse);

    const onDiffCountChange = vi.fn();
    const onDiffPanelOpenChange = vi.fn();
    const messages = [editReply("m1", "/repo/src/a.ts")];
    const workspaceChangedFiles = [changedFile("src/a.ts"), changedFile("src/b.ts")];

    const { result, rerender } = renderHook(
      ({ diffPanelOpen, gitStatusInvalidatedAt }: { diffPanelOpen: boolean; gitStatusInvalidatedAt?: number }) =>
        useThreadChatDiff({
          projectId: "project-1",
          threadId: "thread-1",
          messages,
          worktreePath: "/repo",
          gitStatusInvalidatedAt,
          workspaceChangedFiles,
          diffEnabled: true,
          diffPanelOpen,
          onDiffPanelOpenChange,
          onDiffCountChange,
        }),
      {
        initialProps: { diffPanelOpen: false, gitStatusInvalidatedAt: 100 },
        wrapper: createQueryWrapper(),
      },
    );

    expect(mocks.fetchJson).not.toHaveBeenCalled();
    expect(result.current.threadDiff.diff).toBeUndefined();
    expect(onDiffCountChange).toHaveBeenLastCalledWith(2, true);

    rerender({ diffPanelOpen: true, gitStatusInvalidatedAt: 100 });

    await waitFor(() => expect(result.current.threadDiff.diff?.files).toHaveLength(3));
    expect(mocks.fetchJson).toHaveBeenCalledTimes(1);
    expect(mocks.fetchJson.mock.calls[0]?.[0]).toBe("/api/project/project-1/thread/thread-1?branchDiff=1&scope=branch");
    expect(result.current.diffEntries.map((entry) => entry.file)).toEqual(["src/a.ts", "src/b.ts", "src/committed.ts"]);
    expect(onDiffCountChange).toHaveBeenLastCalledWith(3, false);

    rerender({ diffPanelOpen: false, gitStatusInvalidatedAt: 100 });
    expect(mocks.fetchJson).toHaveBeenCalledTimes(1);
    expect(result.current.diffEntries.map((entry) => entry.file)).toEqual(["src/a.ts", "src/b.ts", "src/committed.ts"]);
    expect(onDiffCountChange).toHaveBeenLastCalledWith(3, false);

    rerender({ diffPanelOpen: true, gitStatusInvalidatedAt: 100 });
    expect(mocks.fetchJson).toHaveBeenCalledTimes(1);
    expect(result.current.diffEntries.map((entry) => entry.file)).toEqual(["src/a.ts", "src/b.ts", "src/committed.ts"]);
  });

  it("defers outdated diff refresh while closed and refreshes with since hash when reopened", async () => {
    mocks.fetchJson
      .mockResolvedValueOnce({
        hash: "hash-v1",
        files: [
          { file: "src/a.ts", patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-1\n+2\n", patchOmitted: false, status: "modified" as const },
        ],
        commits: [],
        turns: [],
      })
      .mockResolvedValueOnce({
        hash: "hash-v2",
        files: [
          { file: "src/a.ts", patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-1\n+3\n", patchOmitted: false, status: "modified" as const },
          { file: "src/new.ts", patch: "--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+hi\n", patchOmitted: false, status: "added" as const },
        ],
        commits: [],
        turns: [],
      });

    const onDiffCountChange = vi.fn();
    const { result, rerender } = renderHook(
      ({ diffPanelOpen, gitStatusInvalidatedAt }: { diffPanelOpen: boolean; gitStatusInvalidatedAt: number }) =>
        useThreadChatDiff({
          projectId: "project-1",
          threadId: "thread-2",
          messages: [],
          gitStatusInvalidatedAt,
          diffEnabled: true,
          diffPanelOpen,
          onDiffPanelOpenChange: vi.fn(),
          onDiffCountChange,
        }),
      {
        initialProps: { diffPanelOpen: true, gitStatusInvalidatedAt: 100 },
        wrapper: createQueryWrapper(),
      },
    );

    await waitFor(() => expect(result.current.diffEntries).toHaveLength(1));
    expect(mocks.fetchJson).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    rerender({ diffPanelOpen: false, gitStatusInvalidatedAt: 200 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(mocks.fetchJson).toHaveBeenCalledTimes(1);
    expect(result.current.diffEntries).toHaveLength(1);

    rerender({ diffPanelOpen: true, gitStatusInvalidatedAt: 200 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(mocks.fetchJson).toHaveBeenCalledTimes(2);
    expect(mocks.fetchJson.mock.calls[1]?.[0]).toBe(
      "/api/project/project-1/thread/thread-2?branchDiff=1&scope=branch&since=hash-v1",
    );
    expect(result.current.diffEntries.map((entry) => entry.file)).toEqual(["src/a.ts", "src/new.ts"]);
    expect(onDiffCountChange).toHaveBeenLastCalledWith(2, false);
  });
});
