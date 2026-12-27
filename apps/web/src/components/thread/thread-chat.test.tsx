// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ChatStatus, UIMessage } from "ai";
import type { ComponentProps, FormEvent, KeyboardEvent, PropsWithChildren } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { SavedThread } from "#/lib/saved-data";

import type { ThreadMessages } from "./thread-messages";

const mocks = vi.hoisted(() => ({
  chat: {
    messages: [] as UIMessage[],
    status: "ready" as ChatStatus,
    setMessages: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    resumeStream: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
    clearError: vi.fn(),
  },
  reloadForStaleChunk: vi.fn(),
  useModelProviders: vi.fn((_enabled: boolean) => ({ modelOptions: [], modelsLoaded: true, connected: true })),
  loadDiffPanel: vi.fn(),
  staleChunkReloadPending: false,
  getAccessToken: vi.fn().mockResolvedValue("test-token"),
  mutation: vi.fn(),
  composerText: "Follow up",
  composerFiles: [] as unknown[],
  resolveImages: vi.fn(async (files: unknown[]) => files),
  composer: {
    textInput: { value: "", setInput: vi.fn(), clear: vi.fn() },
    attachments: { restore: vi.fn() },
  },
  textSetInput: vi.fn(),
  keyBehaviors: { enterBehavior: "queue", modEnterBehavior: "interrupt", altEnterBehavior: "queue" } as {
    enterBehavior: "queue" | "interrupt" | "newline";
    modEnterBehavior: "queue" | "interrupt";
    altEnterBehavior: "queue" | "interrupt";
  },
  pullRequestChecks: { data: undefined as undefined | { headSha: string; truncated: boolean; checks: Array<{ id: string; name: string; status: "success" | "failure" | "pending" | "neutral"; description: string; url: string | null }> } },
  useThreadDiff: vi.fn((_options: unknown) => ({ diff: undefined, pending: false, refreshing: false, error: undefined, outdated: false, refresh: () => {} })),
}));

vi.mock("#/components/thread/use-deferred-chat", () => ({ useDeferredChat: () => mocks.chat }));
vi.mock("#/lib/stale-chunk-reload", () => ({ reloadForStaleChunk: mocks.reloadForStaleChunk, staleChunkReloadPending: () => mocks.staleChunkReloadPending }));
vi.mock("@workos/authkit-tanstack-react-start/client", () => ({
  useAccessToken: () => ({ getAccessToken: mocks.getAccessToken }),
}));
vi.mock("convex/react", () => ({ useMutation: () => mocks.mutation, useQuery: () => undefined }));
vi.mock("#/lib/user-preferences", () => ({
  useUserPreferences: () => ({ preferences: mocks.keyBehaviors, loaded: true, update: vi.fn() }),
}));
vi.mock("#/lib/thread-git-status-query", () => ({
  useThreadGitStatus: () => ({}),
  useThreadDiff: (options: unknown) => mocks.useThreadDiff(options),
  resolveThreadBranchLabel: () => undefined,
}));
vi.mock("#/lib/project-pull-requests", () => ({
  useProjectPullRequestChecks: () => mocks.pullRequestChecks,
}));
vi.mock("#/lib/model-providers", () => ({
  useModelProviders: mocks.useModelProviders,
}));
vi.mock("./thread-messages", () => ({
  ThreadMessages: ({ messages, earlierMessages, activeRunStartedAt, diffEntries, onForkReply, onSelectChangedFile, onSubmitMessage }: ComponentProps<typeof ThreadMessages>) => (
    <>
      <output data-testid="shown">{messages.map(({ id }) => id).join()}</output>
      <output data-testid="earlier">{earlierMessages?.waiting ? "waiting" : earlierMessages?.more ? "more" : "none"}</output>
      {onForkReply ? <button>Fork</button> : null}
      {diffEntries.map(({ id, file, additions, deletions }) => (
        <button key={id} onClick={() => void onSelectChangedFile?.({ file, additions, deletions })}>{file}</button>
      ))}
      <output data-testid="run-start">{activeRunStartedAt ?? "idle"}</output>
      <button onClick={() => void onSubmitMessage("Continue")}>Send message</button>
    </>
  ),
}));
vi.mock("./thread-diff-panel", () => {
  mocks.loadDiffPanel();
  return {
    ThreadDiffPanel: ({ open }: { open: boolean }) => (
      <aside data-testid="lazy-diff-panel" data-open={String(open)} />
    ),
  };
});
vi.mock("#/components/ai-elements/pierre-diff-view", () => ({ usePierreDiffPreferences: () => ({ autoRefresh: true }) }));
vi.mock("./thread-subagents", () => ({
  useThreadSubagents: () => undefined,
  ThreadSubagentsPanel: () => null,
}));
vi.mock("#/components/agent-model-picker", () => ({ AgentModelPicker: () => null }));
vi.mock("./prompt-image-uploads", () => ({
  usePromptImageUploadManager: () => ({ resolveMessageImages: mocks.resolveImages }),
  PromptImageAttachments: () => null,
  PromptAddMenu: () => null,
}));
vi.mock("#/components/ai-elements/prompt-input", () => {
  const Container = ({ children }: PropsWithChildren) => <div>{children}</div>;
  return {
    PromptInput: ({ children, onSubmit }: PropsWithChildren<{ onSubmit: (message: { text: string; files: unknown[] }, event: FormEvent<HTMLFormElement>) => unknown }>) => (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void onSubmit({ text: mocks.composerText, files: mocks.composerFiles }, event);
        }}
      >
        {children}
        <button type="submit">Composer submit</button>
      </form>
    ),
    usePromptInputController: () => mocks.composer,
    PromptInputProvider: Container,
    PromptInputBody: Container,
    PromptInputFooter: Container,
    PromptInputHeader: Container,
    PromptInputTools: Container,
    PromptInputTextarea: ({ onKeyDown, placeholder }: { onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void; placeholder?: string }) => (
      <textarea
        aria-label="Composer"
        placeholder={placeholder}
        onKeyDown={(event) => {
          onKeyDown(event);
          if (event.key === "Enter" && !event.shiftKey && !event.defaultPrevented) event.currentTarget.form?.requestSubmit();
        }}
      />
    ),
    usePromptInputText: () => ({ value: "", setInput: mocks.textSetInput, clear: () => {} }),
    PromptInputSubmit: ({ onStop, status }: { onStop: () => void; status: string }) => <button onClick={onStop} data-status={status}>Stop</button>,
  };
});

import { ThreadChat } from "./thread-chat";

const props = {
  projectId: "project-1",
  threadId: "thread-1",
  initialMessages: [],
  disabled: false,
  diffPanelOpen: false,
  gitStatusEnabled: false,
  onDiffPanelOpenChange: () => {},
  onDiffCountChange: () => {},
} satisfies ComponentProps<typeof ThreadChat>;

beforeEach(() => {
  mocks.staleChunkReloadPending = false;
  window.sessionStorage.clear();
  mocks.chat.status = "ready";
  mocks.chat.messages = [];
  mocks.composerText = "Follow up";
  mocks.composerFiles = [];
  mocks.keyBehaviors = { enterBehavior: "queue", modEnterBehavior: "interrupt", altEnterBehavior: "queue" };
  mocks.chat.sendMessage = vi.fn().mockResolvedValue(undefined);
  mocks.pullRequestChecks.data = undefined;
  vi.spyOn(Date, "now").mockReturnValue(10_000);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null)));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("ThreadChat with a saved copy", () => {
  const reply = (id: string) => ({ id, role: "assistant" as const, parts: [], changes: [{ file: `${id}.ts`, additions: 1, deletions: 0 }] });
  const saved = { thread: { projectId: "project-1", title: "Saved" }, messages: [reply("a1"), reply("a2")] } as unknown as SavedThread;
  const thread = { threadId: "thread-1", featureBranch: "live" } as Doc<"threads">;
  const running = { currentRunId: "run-1", thread };

  it("shows the copy without acting on it, then gives way to live messages", async () => {
    const onDiffPanelOpenChange = vi.fn();
    const { rerender } = render(<ThreadChat {...props} {...running} loading saved={saved} onDiffPanelOpenChange={onDiffPanelOpenChange} />);
    expect(screen.getByTestId("shown").textContent).toBe("a1,a2");
    expect(screen.getByTestId("run-start").textContent).toBe("idle");
    expect(screen.queryByRole("button", { name: "Fork" })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send message" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Composer submit" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "a2.ts" })));
    expect(mocks.chat.sendMessage).not.toHaveBeenCalled();
    expect(mocks.chat.resumeStream).not.toHaveBeenCalled();
    expect(mocks.mutation).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(onDiffPanelOpenChange).toHaveBeenCalledExactlyOnceWith(true);
    expect(mocks.useModelProviders).not.toHaveBeenCalledWith(true);

    mocks.chat.messages = [{ id: "a2", role: "assistant", parts: [] }];
    await act(async () => rerender(<ThreadChat {...props} thread={thread} saved={saved} />));
    expect(screen.getByTestId("shown").textContent).toBe("a1,a2");
    expect(screen.queryByRole("button", { name: "a2.ts" })).toBeNull();
    expect(screen.getByRole("button", { name: "Fork" })).toBeDefined();
    expect(mocks.useModelProviders).toHaveBeenLastCalledWith(true);

    await act(async () => rerender(<ThreadChat {...props} thread={thread} saved={saved} historyLoaded initialMessages={mocks.chat.messages} />));
    expect(screen.getByTestId("shown").textContent).toBe("a2");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send message" })));
    expect(mocks.chat.sendMessage).toHaveBeenLastCalledWith({ text: "Continue" });
  });

  it("says that earlier messages are missing from the copy until the live history is there", async () => {
    const earlier = { more: false, loading: false, failed: false, load: () => {} };
    const chat = (extra: Partial<ComponentProps<typeof ThreadChat>>) => <ThreadChat {...props} earlierMessages={earlier} saved={{ ...saved, more: true }} {...extra} />;
    const missing = () => screen.getByTestId("earlier").textContent;
    const { rerender } = render(chat({ loading: true }));
    expect(missing()).toBe("waiting");

    mocks.chat.messages = [{ id: "a2", role: "assistant", parts: [] }];
    await act(async () => rerender(chat({ thread, earlierMessages: { ...earlier, more: true } })));
    expect(missing()).toBe("waiting");
    await act(async () => rerender(chat({ thread, historyLoaded: true, initialMessages: mocks.chat.messages, earlierMessages: { ...earlier, more: true } })));
    expect(missing()).toBe("more");

    mocks.chat.messages = [];
    await act(async () => rerender(chat({ loading: true, saved: { ...saved, more: false } })));
    expect(missing()).toBe("none");
    await act(async () => rerender(chat({ loading: true, saved: undefined })));
    expect(missing()).toBe("none");
  });

  it("does not load the changes panel for a saved copy", async () => {
    render(<ThreadChat {...props} loading saved={saved} diffPanelOpen />);
    expect(screen.getByLabelText("Loading workspace panel")).toBeDefined();
    await act(async () => undefined);
    expect(screen.queryByTestId("lazy-diff-panel")).toBeNull();
  });
});

describe("ThreadChat follow-ups while the agent runs", () => {
  const composer = () => screen.getByLabelText("Composer");
  const pressEnter = (init: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {}) =>
    act(async () => { fireEvent.keyDown(composer(), { key: "Enter", ...init }); });
  const queuedText = () => screen.getByRole("region", { name: "Queued messages" }).textContent;

  it("keeps a queued message that could not be prepared and retries it on Send now", async () => {
    mocks.chat.status = "streaming";
    const image = { type: "file", mediaType: "image/png", url: "data:image/png;base64,AA==" };
    mocks.composerFiles = [image];
    mocks.resolveImages.mockRejectedValueOnce(new Error("Image upload failed."));
    const { rerender } = render(<ThreadChat {...props} />);
    await pressEnter();

    mocks.chat.status = "ready";
    await act(async () => rerender(<ThreadChat {...props} />));
    expect(mocks.chat.sendMessage).not.toHaveBeenCalled();
    expect(queuedText()).toContain("Couldn't send");

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send queued message now" })));
    expect(mocks.chat.sendMessage).toHaveBeenCalledExactlyOnceWith({ text: "Follow up", files: [image] });
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();
  });

  it("holds an ordinary prompt without reloading when the chat chunk is stale", async () => {
    mocks.reloadForStaleChunk.mockClear();
    mocks.chat.sendMessage.mockRejectedValueOnce(new Error("Failed to fetch dynamically imported module"));
    render(<ThreadChat {...props} />);
    await pressEnter();
    expect(queuedText()).toContain("Follow up");
    expect(mocks.reloadForStaleChunk).not.toHaveBeenCalled();
  });

  it("keeps a queued message whose send fails and retries it on Send now", async () => {
    mocks.chat.status = "streaming";
    mocks.chat.sendMessage = vi.fn()
      .mockRejectedValueOnce(new Error("Failed to fetch dynamically imported module"))
      .mockResolvedValue(undefined);
    const { rerender } = render(<ThreadChat {...props} />);
    await pressEnter();

    mocks.chat.status = "ready";
    await act(async () => rerender(<ThreadChat {...props} />));
    expect(mocks.chat.sendMessage).toHaveBeenCalledOnce();
    expect(queuedText()).toContain("Follow up");
    expect(queuedText()).toContain("Couldn't send");

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send queued message now" })));
    expect(mocks.chat.sendMessage).toHaveBeenCalledTimes(2);
    expect(mocks.chat.sendMessage).toHaveBeenLastCalledWith({ text: "Follow up" });
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();
  });

  it("keeps a new thread's first prompt when its send fails", async () => {
    mocks.chat.sendMessage = vi.fn().mockRejectedValueOnce(new Error("Failed to fetch dynamically imported module"));
    await act(async () => render(<ThreadChat {...props} threadId="thread-first-prompt" initialPrompt="Build the thing" />));

    expect(mocks.chat.sendMessage).toHaveBeenCalledExactlyOnceWith({ text: "Build the thing" });
    expect(queuedText()).toContain("Build the thing");
    expect(queuedText()).toContain("Couldn't send");
  });

  it("hands a new thread's first prompt to the reloaded page when the app reloads for a new deploy", async () => {
    window.sessionStorage.setItem("thread-prompt-handoff:thread-reload", JSON.stringify({ text: "Build the thing", files: [] }));
    mocks.chat.sendMessage = vi.fn(async () => {
      mocks.staleChunkReloadPending = true;
      throw new Error("Failed to fetch dynamically imported module");
    });
    await act(async () => render(<ThreadChat {...props} threadId="thread-reload" />));

    expect(mocks.chat.sendMessage).toHaveBeenCalledExactlyOnceWith({ text: "Build the thing" });
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();
    expect(mocks.reloadForStaleChunk).toHaveBeenCalledWith(expect.any(Error));
    expect(window.sessionStorage.getItem("thread-prompt-handoff:thread-reload:submitted")).toBeNull();
    expect(JSON.parse(window.sessionStorage.getItem("thread-prompt-handoff:thread-reload") ?? "null"))
      .toEqual({ text: "Build the thing", files: [] });
  });

  it("keeps a queued message when another client starts a run while its images upload", async () => {
    const image = { type: "file", mediaType: "image/png", url: "data:image/png;base64,AA==" };
    let finishUpload = (_files: unknown[]) => {};
    mocks.resolveImages.mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve; }));
    const { rerender } = render(<ThreadChat {...props} />);
    mocks.composerFiles = [image];
    await pressEnter();

    rerender(<ThreadChat {...props} currentRunId="autopilot-run" />);
    await act(async () => finishUpload([image]));
    expect(mocks.chat.sendMessage).not.toHaveBeenCalled();
    expect(queuedText()).toContain("Follow up");

    await act(async () => rerender(<ThreadChat {...props} />));
    expect(mocks.chat.sendMessage).toHaveBeenCalledExactlyOnceWith({ text: "Follow up", files: [image] });
  });

  it("does not send a queued message that was edited while its images uploaded", async () => {
    const image = { type: "file", mediaType: "image/png", url: "data:image/png;base64,AA==" };
    let finishUpload = (_files: unknown[]) => {};
    mocks.resolveImages.mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve; }));
    render(<ThreadChat {...props} />);
    mocks.composerFiles = [image];
    await pressEnter();

    fireEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
    await act(async () => finishUpload([image]));
    expect(mocks.chat.sendMessage).not.toHaveBeenCalled();
    expect(mocks.composer.attachments.restore).toHaveBeenCalledWith([image]);
  });

  it("loads the changes panel on first open and keeps it mounted when closed", async () => {
    const { rerender } = render(<ThreadChat {...props} diffPanelOpen={false} />);
    await act(async () => {});

    expect(mocks.loadDiffPanel).not.toHaveBeenCalled();
    expect(screen.queryByTestId("lazy-diff-panel")).toBeNull();

    rerender(<ThreadChat {...props} diffPanelOpen />);
    const panel = await screen.findByTestId("lazy-diff-panel");
    expect(panel.getAttribute("data-open")).toBe("true");

    rerender(<ThreadChat {...props} diffPanelOpen={false} />);
    expect(screen.getByTestId("lazy-diff-panel")).toBe(panel);
    expect(panel.getAttribute("data-open")).toBe("false");
    expect(mocks.loadDiffPanel).toHaveBeenCalledTimes(1);
  });
});

describe("ThreadChat branch diff gating", () => {
  it("disables branchDiff fetching while the changes panel is closed and keeps the header count from gitStatus", () => {
    const onDiffCountChange = vi.fn();
    const thread = {
      gitStatus: {
        isRepo: true,
        detachedHead: false,
        baseBranch: "main",
        hasWorkingTreeChanges: true,
        changedFiles: [
          { path: "src/a.ts", indexStatus: " ", workingTreeStatus: "M", additions: 4, deletions: 1 },
          { path: "src/b.ts", indexStatus: "A", workingTreeStatus: " ", additions: 10, deletions: 0 },
        ],
        changedFilesTruncated: false,
        hasRemote: true,
        hasUpstream: true,
        remoteStatus: "available",
        aheadCount: 1,
        behindCount: 0,
        aheadOfBaseCount: 1,
        diverged: false,
        kind: "uncommitted",
        checkedAt: 100,
      },
    } as ComponentProps<typeof ThreadChat>["thread"];

    const { rerender } = render(
      <ThreadChat
        {...props}
        thread={thread}
        gitStatusEnabled
        diffPanelOpen={false}
        onDiffCountChange={onDiffCountChange}
      />,
    );

    expect(mocks.useThreadDiff).toHaveBeenLastCalledWith(expect.objectContaining({
      enabled: false,
      watching: false,
    }));
    expect(onDiffCountChange).toHaveBeenLastCalledWith(2, true);

    rerender(
      <ThreadChat
        {...props}
        thread={thread}
        gitStatusEnabled
        diffPanelOpen
        onDiffCountChange={onDiffCountChange}
      />,
    );

    expect(mocks.useThreadDiff).toHaveBeenLastCalledWith(expect.objectContaining({
      enabled: true,
      watching: true,
    }));
  });
});
