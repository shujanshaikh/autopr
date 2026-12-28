// @vitest-environment jsdom

import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { projectListRow } from "@autopr/backend/convex/lib/projectListRow";
import { threadListRow } from "@autopr/backend/convex/lib/threadListRow";
import { autopilotWakeText } from "./autopilot-wake";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { UIMessage } from "ai";
import { useEffect, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { PullRequestSnapshot } from "./autopilot-wake";
import { appendDiffPromptContexts } from "./thread-diff";

import {
  savedChanges,
  savedData,
  SavedDataShown,
  savedPreferences,
  savedProjects,
  savedThread,
  savedThreadRows,
  useLiveOrSaved,
  useSavedDataAfterFrame,
  useSavedThread,
  useSaveThread,
  withSavedMessages,
} from "./saved-data";

const SECRET = "do-not-keep-this";

const thread = {
  threadId: "t1",
  projectId: "p1",
  authorId: "ada",
  title: "Fix login",
  createdAt: 1,
  updatedAt: 2,
  featureBranch: "fix/login",
  worktreePath: "/work/app",
  worktreeError: SECRET,
  sandboxId: SECRET,
  sandboxEnvironmentVariables: [{ key: "TOKEN", value: SECRET }],
  agentProvider: "anthropic",
  agentModel: "claude-opus-5-6",
  pilot: { face: "cozy", needsYou: 2, purpose: SECRET },
  gitStatus: { currentBranch: "fix/login-2", hasWorkingTreeChanges: true, headSha: SECRET, changedFiles: [{ path: "src/b.ts", additions: 4, deletions: 1 }] },
  lastRun: { runId: SECRET },
} as unknown as Doc<"threads">;

const patch = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-do-not-keep-this\n+one\n+two\n";
const messages = [
  {
    id: "u1",
    role: "user",
    parts: [
      { type: "text", text: "Look at this" },
      { type: "file", mediaType: "image/png", filename: "shot.png", url: `https://files.test/shot?signature=${SECRET}`, providerMetadata: { autopr: { r2Key: SECRET } } },
    ],
  },
  {
    id: "a1",
    role: "assistant",
    metadata: { run: { durationSeconds: 42 }, usage: { inputTokens: 5, outputTokens: 7, cost: { total: 0.5 } }, contextUsage: { totalTokens: 12, limit: 200, note: SECRET }, other: SECRET },
    parts: [
      { type: "reasoning", text: SECRET },
      {
        type: "dynamic-tool", toolName: "edit_file", toolCallId: "call-1", state: "output-available",
        input: { path: "src/a.ts", replace: SECRET },
        output: { content: SECRET, details: { path: "/work/app/src/a.ts", diff: { renderer: "pierre", patch, oldContent: SECRET, newContent: SECRET } } },
      },
      { type: "data-unknown", data: SECRET },
      { type: "text", text: "Fixed." },
    ],
  },
] as unknown as UIMessage[];

beforeEach(() => {
  vi.spyOn(savedData, "save").mockImplementation(() => undefined);
  vi.spyOn(savedData, "remove").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("keeps only the named fields of a thread, never file contents, tool output, links or secrets", () => {
  const kept = savedThread(thread, messages, thread.gitStatus!.changedFiles);
  const text = JSON.stringify(kept);
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain("https://");
  expect(JSON.parse(text)).toEqual({
    thread: {
      projectId: "p1", title: "Fix login", featureBranch: "fix/login", branchLabel: "fix/login-2",
      agentProvider: "anthropic", agentModel: "claude-opus-5-6", pilot: { face: "cozy", needsYou: 2 },
    },
    messages: [
      {
        id: "u1", role: "user", changes: [], metadata: {},
        parts: [{ type: "text", text: "Look at this" }, { type: "file", mediaType: "image/png", filename: "shot.png", url: "" }],
      },
      {
        id: "a1", role: "assistant",
        changes: [{ file: "src/a.ts", additions: 2, deletions: 1 }, { file: "src/b.ts", additions: 4, deletions: 1 }],
        metadata: {
          run: { durationSeconds: 42 },
          usage: { inputTokens: 5, outputTokens: 7, totalTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } },
          contextUsage: { totalTokens: 12, limit: 200 },
        },
        parts: [
          { type: "reasoning", text: "" },
          { type: "dynamic-tool", toolName: "edit_file", toolCallId: "call-1", state: "output-available" },
          { type: "text", text: "Fixed." },
        ],
      },
    ],
    more: false,
  });
});

it("keeps the newest messages that fit", () => {
  const long = (id: string) => ({ id, role: "assistant", parts: [{ type: "text", text: "x".repeat(50 * 1_024) }] }) as UIMessage;
  expect(savedThread(thread, ["1", "2", "3", "4"].map(long), [])?.messages.map(({ id }) => id)).toEqual(["3", "4"]);
  const many = Array.from({ length: 48 }, (_, index) => ({ id: `${index}`, role: "assistant", parts: [{ type: "text", text: "short" }] }) as UIMessage);
  expect(savedThread(thread, many, [])?.messages.map(({ id }) => id)).toEqual(many.slice(-10).map(({ id }) => id));
  expect(savedThread(thread, [{ ...long("1"), parts: [{ type: "text", text: "x".repeat(200 * 1_024) }] }], [])).toBeUndefined();
});

it("remembers that a conversation has earlier messages than the ones it keeps", () => {
  const many = Array.from({ length: 11 }, (_, index) => ({ id: `${index}`, role: "user", parts: [] }) as UIMessage);
  expect(savedThread(thread, many, [])?.more).toBe(true);
  expect(savedThread(thread, many.slice(0, 10), [])?.more).toBe(false);
  expect(savedThread(thread, many.slice(0, 10), [], true)?.more).toBe(true);
});

it("keeps only the named fields of projects, thread rows and preferences", () => {
  const project = {
    projectId: "p1", repoFullName: "acme/app", repoOwner: "acme", repoName: "app", defaultBranch: "main", updatedAt: 1,
    agentSettings: { subAgentsEnabled: true, model: { provider: "openai", modelId: "gpt" }, workerInstructions: SECRET },
    sandboxEnvironmentVariables: [{ key: "TOKEN", value: SECRET }],
  } as unknown as Doc<"projects">;
  const [savedProject] = savedProjects([{ ...project, ...projectListRow(project) }]);
  expect(JSON.stringify(savedProject)).not.toContain(SECRET);
  expect(savedProject).toMatchObject({ repoFullName: "acme/app", agentSettings: { model: { modelId: "gpt" } } });

  const running = threadListRow({ ...thread, run: { status: "running", runId: SECRET, assistantMessageId: "a1" } });
  const [row] = savedThreadRows([{ ...running, extra: SECRET } as typeof running]);
  expect(JSON.stringify(row)).not.toContain(SECRET);
  expect(row).toMatchObject({ threadId: "t1", title: "Fix login", activity: "idle", run: undefined });

  expect(savedPreferences({ sidebarPages: ["drive"], commitInstructions: SECRET })).toEqual({ sidebarPages: ["drive"] });
});

it("puts saved messages before the live ones and gives way to them", () => {
  const saved = savedThread(thread, messages, [])!.messages;
  const live = [{ ...messages[1]!, parts: [{ type: "text" as const, text: "Live." }] }];
  expect(withSavedMessages(saved, live, undefined).messages).toEqual([saved[0], live[0]]);
  expect(savedChanges(withSavedMessages(saved, live, undefined).saved)).toEqual([]);
  expect(savedChanges(withSavedMessages(saved, [], undefined).saved)).toMatchObject([{ messageId: "a1", file: "src/a.ts", additions: 2, deletions: 1, patch: "" }]);
  expect(withSavedMessages(undefined, live, undefined).messages).toBe(live);
  expect(withSavedMessages(saved, live, [messages[0]!, live[0]!]).messages).toEqual([saved[0], live[0]]);
  expect(withSavedMessages(saved, live, live).messages).toBe(live);
});

it("never puts saved messages before a turn that may not follow them", () => {
  const saved = savedThread(thread, messages, [])!.messages;
  const later = [{ id: "u9", role: "user" as const, parts: [] }, { id: "a9", role: "assistant" as const, parts: [] }];
  expect(withSavedMessages(saved, later, undefined).messages).toBe(later);
});

const shown = ({ children }: { children: ReactNode }) => <SavedDataShown value={2}>{children}</SavedDataShown>;

it("draws the copy after the frame, the page first and the thread list in a second step", async () => {
  vi.spyOn(savedData, "read").mockReturnValue(["saved"]);
  vi.spyOn(savedData, "confirmed").mockReturnValue(true);
  const seen: Array<{ page: boolean; list: boolean }> = [];
  const Reader = () => {
    const page = useSavedThread("t1", undefined) !== undefined;
    const list = useLiveOrSaved<string[], string[]>("threads", undefined, (live) => live) !== undefined;
    useEffect(() => {
      seen.push({ page, list });
    }, [list, page]);
    return null;
  };
  const Page = ({ frameShown }: { frameShown: boolean }) => (
    <SavedDataShown value={useSavedDataAfterFrame(frameShown)}><Reader /></SavedDataShown>
  );
  const nextPaint = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  const { rerender } = render(<Page frameShown={false} />);
  await nextPaint();
  rerender(<Page frameShown />);
  expect(seen).toEqual([{ page: false, list: false }]);
  await nextPaint();
  await nextPaint();
  expect(seen).toEqual([{ page: false, list: false }, { page: true, list: false }, { page: true, list: true }]);
});

it("keeps what a person wrote, but not the code or the review comments the app put after it", () => {
  const contexts = ["one", `a </code_context>\n${SECRET}`].map((content, line) =>
    ({ id: `${line}`, file: "src/a.ts", start: line, end: line, side: "additions" as const, endSide: "additions" as const, content: `${content} ${SECRET}` }));
  const feedback = autopilotWakeText("review", {
    detail: { number: 7, headSha: "abcdef0123", baseRef: "main" },
  } as unknown as PullRequestSnapshot, [], [{ path: "src/a.ts", line: 3, body: SECRET }] as unknown as Parameters<typeof autopilotWakeText>[3]);
  const texts = [appendDiffPromptContexts("Rename this", contexts), appendDiffPromptContexts("", contexts), feedback, "Use `<code_context path=` here"];
  const rows = texts.map((text, index) => ({ id: `u${index}`, role: "user", parts: [{ type: "text", text }] })) as UIMessage[];
  const kept = savedThread(thread, rows, []);
  expect(JSON.stringify(kept)).not.toContain(SECRET);
  const keptTexts = kept?.messages.map(({ parts }) => parts.map((part) => part.type === "text" ? part.text : part.type).join());
  expect(keptTexts?.slice(0, 2)).toEqual(["Rename this\n\n…", "…"]);
  expect(keptTexts?.[2]).toMatch(/^Autopr autopilot: new review feedback on PR #7/);
  expect(keptTexts?.[3]).toBe("Use `<code_context path=` here");
});

it("answers with live data as soon as there is any, even when it is empty", () => {
  vi.spyOn(savedData, "read").mockReturnValue(["saved"]);
  const pick = (value: string[]) => value;
  const { result, rerender } = renderHook(({ live }: { live?: string[] }) => useLiveOrSaved("threads", live, pick), { initialProps: {}, wrapper: shown });
  expect(result.current).toEqual(["saved"]);
  expect(savedData.save).not.toHaveBeenCalled();
  rerender({ live: [] });
  expect(result.current).toEqual([]);
  expect(savedData.save).toHaveBeenCalledOnce();
});

it("does not start on the copy of a thread that is already live, and keeps one that is on the screen", () => {
  vi.spyOn(savedData, "read").mockReturnValue({ messages: [] });
  const seen: boolean[] = [];
  const Reader = ({ live }: { live?: object }) => {
    seen.push(useSavedThread("t1", live) !== undefined);
    return null;
  };
  const view = (step: number, live?: object) => <SavedDataShown value={step}><Reader live={live} /></SavedDataShown>;
  const late = render(view(0, thread));
  late.rerender(view(2, thread));
  expect(seen).not.toContain(true);
  late.unmount();
  const early = render(view(2));
  early.rerender(view(2, thread));
  expect(seen.at(-1)).toBe(true);
});

it("takes the copy off the screen in the same render that removes it", () => {
  let listener = () => {};
  let value: unknown = { messages: [] };
  vi.spyOn(savedData, "subscribe").mockImplementation((next) => {
    listener = next;
    return () => undefined;
  });
  vi.spyOn(savedData, "read").mockImplementation(() => value);
  const seen: unknown[] = [];
  renderHook(() => seen.push(useSavedThread("t1", undefined)), { wrapper: shown });
  expect(seen.at(-1)).toBe(value);
  seen.length = 0;
  act(() => {
    value = undefined;
    listener();
  });
  expect(seen.every((copy) => copy === undefined)).toBe(true);
});

it.each([
  ["is running", { run: { status: "running", runId: "r", assistantMessageId: "a" } }],
  ["is queued", { run: { status: "queued", assistantMessageId: "a", expiresAt: 1 } }],
  ["is a side thread", { parentThreadId: "t0" }],
  ["is a subagent", { subagent: { path: "1" } }],
])("does not save a thread that %s", (_name, fields) => {
  renderHook(() => useSaveThread("t1", { ...thread, ...fields } as Doc<"threads">, messages, false));
  expect(savedData.save).not.toHaveBeenCalled();
});

it("saves a settled thread once its messages are complete, and removes a deleted one", () => {
  const { rerender } = renderHook(({ live, rows, more = false }: { live: Doc<"threads"> | null; rows?: UIMessage[]; more?: boolean }) => useSaveThread("t1", live, rows, more), {
    initialProps: { live: thread } as { live: Doc<"threads"> | null; rows?: UIMessage[]; more?: boolean },
  });
  expect(savedData.save).not.toHaveBeenCalled();
  rerender({ live: thread, rows: messages });
  expect(savedData.save).toHaveBeenCalledExactlyOnceWith("thread:t1", expect.any(Function));
  rerender({ live: thread, rows: messages, more: true });
  expect(vi.mocked(savedData.save).mock.lastCall?.[1]()).toMatchObject({ more: true });
  rerender({ live: null });
  expect(savedData.remove).toHaveBeenCalledWith("thread:t1");
});
