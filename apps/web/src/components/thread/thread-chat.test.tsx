// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ChatTransportEvent, useTriggerChatTransport } from "@trigger.dev/sdk/chat/react";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { ChatStatus, UIMessage } from "ai";
import type { ComponentProps, FormEvent, KeyboardEvent, PropsWithChildren } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { TriggerChatTransport } from "#/lib/trigger-chat-transport";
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
  sessionOptions: vi.fn<(options: Parameters<typeof useTriggerChatTransport>[0]) => void>(),
  taskOptions: vi.fn<(options: ConstructorParameters<typeof TriggerChatTransport>[0]) => void>(),
  sessionTransport: { stopGeneration: vi.fn().mockResolvedValue(undefined) },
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
}));

vi.mock("@ai-sdk/react", () => ({ useChat: () => mocks.chat }));
vi.mock("@trigger.dev/sdk/chat/react", () => ({
  useTriggerChatTransport: (options: Parameters<typeof useTriggerChatTransport>[0]) => {
    mocks.sessionOptions(options);
    return mocks.sessionTransport;
  },
}));
vi.mock("#/lib/trigger-chat-transport", () => ({
  TriggerChatTransport: class {
    constructor(options: ConstructorParameters<typeof TriggerChatTransport>[0]) {
      mocks.taskOptions(options);
    }
  },
}));
vi.mock("@workos/authkit-tanstack-react-start/client", () => ({
  useAccessToken: () => ({ getAccessToken: mocks.getAccessToken }),
}));
vi.mock("convex/react", () => ({ useMutation: () => mocks.mutation, useQuery: () => undefined }));
vi.mock("#/lib/user-preferences", () => ({
  useUserPreferences: () => ({ preferences: mocks.keyBehaviors, loaded: true, update: vi.fn() }),
}));
vi.mock("#/lib/thread-git-status-query", () => ({
  useThreadGitStatus: () => ({}),
  useThreadDiff: () => ({ diff: undefined, pending: false, refreshing: false, error: undefined, outdated: false, refresh: () => {} }),
  resolveThreadBranchLabel: () => undefined,
}));
vi.mock("#/lib/project-pull-requests", () => ({
  useProjectPullRequestChecks: () => mocks.pullRequestChecks,
}));
vi.mock("#/lib/model-providers", () => ({
  useModelProviders: () => ({ modelOptions: [], modelsLoaded: true, connected: true }),
}));
vi.mock("./thread-messages", () => ({
  ThreadMessages: ({ activeRunStartedAt, onSubmitMessage }: ComponentProps<typeof ThreadMessages>) => (
    <>
      <output data-testid="run-start">{activeRunStartedAt ?? "idle"}</output>
      <button onClick={() => void onSubmitMessage("Continue")}>Send message</button>
    </>
  ),
}));
vi.mock("./thread-computer-preview", () => ({ ThreadComputerPreview: () => null }));
vi.mock("./thread-diff-panel", () => ({ ThreadDiffPanel: () => null }));
vi.mock("#/components/ai-elements/pierre-diff-view", () => ({ usePierreDiffPreferences: () => ({ autoRefresh: true }) }));
vi.mock("./thread-sub-agent-activity", () => ({
  latestSubAgentActivity: () => undefined,
  ThreadSubAgentActivityPanel: () => null,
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
    PromptInputSubmit: ({ onStop }: { onStop: () => void }) => <button onClick={onStop}>Stop</button>,
  };
});

import { ThreadChat } from "./thread-chat";

const props = {
  projectId: "project-1",
  threadId: "thread-1",
  initialMessages: [],
  disabled: false,
  diffPanelOpen: false,
  demoRecordingExperimentEnabled: false,
  gitStatusEnabled: false,
  onDiffPanelOpenChange: () => {},
  onDiffCountChange: () => {},
} satisfies ComponentProps<typeof ThreadChat>;

function emitSessionEvent(event: ChatTransportEvent) {
  act(() => mocks.sessionOptions.mock.lastCall?.[0].onEvent?.(event));
}

function expectRunStart(timestamp: number | "idle") {
  expect(screen.getByTestId("run-start").textContent).toBe(String(timestamp));
}

beforeEach(() => {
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
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ publicAccessToken: "session-token" })));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("ThreadChat run timer lifecycle", () => {
  it.each(["ready", "streaming"] as const)("resets a replaced remote task run while chat status stays %s", (status) => {
    mocks.chat.status = status;
    const { rerender } = render(<ThreadChat {...props} currentRunId="run-a" />);
    expectRunStart(10_000);

    vi.mocked(Date.now).mockReturnValue(30_000);
    rerender(<ThreadChat {...props} currentRunId="run-b" />);
    expectRunStart(30_000);

    vi.mocked(Date.now).mockReturnValue(40_000);
    mocks.chat.status = "ready";
    rerender(<ThreadChat {...props} currentRunId="run-b" />);
    expectRunStart(30_000);

    act(() => { void mocks.taskOptions.mock.lastCall?.[0].onChatEnd?.({ chatId: props.threadId, chunkIndex: 0 }); });
    rerender(<ThreadChat {...props} />);
    expectRunStart("idle");
  });

  it("starts consecutive submissions and preserves the start when the task ID arrives", async () => {
    const { rerender } = render(<ThreadChat {...props} />);
    await act(async () => fireEvent.click(screen.getByText("Send message")));
    expectRunStart(10_000);
    expect(mocks.chat.sendMessage).toHaveBeenCalledWith({ text: "Continue" });

    vi.mocked(Date.now).mockReturnValue(15_000);
    act(() => { void mocks.taskOptions.mock.lastCall?.[0].onChatSendMessage?.(
      new Response(null, { headers: { "x-trigger-run-id": "run-a" } }),
      { chatId: props.threadId, trigger: "submit-message", messages: [] },
    ); });
    rerender(<ThreadChat {...props} currentRunId="run-a" />);
    expectRunStart(10_000);

    act(() => { void mocks.taskOptions.mock.lastCall?.[0].onChatEnd?.({ chatId: props.threadId, chunkIndex: 0 }); });
    rerender(<ThreadChat {...props} />);
    expectRunStart("idle");

    vi.mocked(Date.now).mockReturnValue(30_000);
    await act(async () => fireEvent.click(screen.getByText("Send message")));
    expectRunStart(30_000);
  });

  it("resets session turns, preserves reconnects, and clears completion and stop", async () => {
    mocks.chat.status = "streaming";
    await act(async () => {
      render(<ThreadChat {...props} currentRunId="session-run" thread={{ currentRunTransport: "session", isLive: true } as Doc<"threads">} />);
    });
    emitSessionEvent({ type: "message-sent", chatId: props.threadId, source: "submit-message", timestamp: 12_000, durationMs: 0 });
    expectRunStart(12_000);
    emitSessionEvent({ type: "message-sent", chatId: props.threadId, source: "regenerate-message", timestamp: 30_000, durationMs: 0 });
    expectRunStart(30_000);
    emitSessionEvent({ type: "stream-connected", chatId: props.threadId, timestamp: 35_000, resumed: true });
    emitSessionEvent({ type: "first-chunk", chatId: props.threadId, timestamp: 36_000 });
    expectRunStart(30_000);
    emitSessionEvent({ type: "turn-completed", chatId: props.threadId, timestamp: 40_000 });
    expectRunStart("idle");

    emitSessionEvent({ type: "message-sent", chatId: props.threadId, source: "submit-message", timestamp: 50_000, durationMs: 0 });
    expectRunStart(50_000);
    fireEvent.click(screen.getByText("Stop"));
    expectRunStart("idle");
    expect(mocks.sessionTransport.stopGeneration).toHaveBeenCalledWith(props.threadId);
  });

  it("lets a follow-up be sent after a failed send without a reload", async () => {
    mocks.chat.status = "error";
    render(<ThreadChat {...props} />);
    await act(async () => fireEvent.click(screen.getByText("Send message")));
    expect(mocks.chat.clearError).toHaveBeenCalled();
    expect(mocks.chat.sendMessage).toHaveBeenCalledWith({ text: "Continue" });
  });

  it("attaches to the run the server started after a failed send", () => {
    mocks.chat.status = "error";
    mocks.chat.messages = [{ id: "user-1", role: "user", parts: [{ type: "text", text: "hi" }] }];
    const { rerender } = render(<ThreadChat {...props} />);
    expect(mocks.chat.resumeStream).not.toHaveBeenCalled();
    rerender(<ThreadChat {...props} currentRunId="run-started" />);
    expect(mocks.chat.resumeStream).toHaveBeenCalledOnce();
  });

  it("resumes a new run even while chat state still holds the previous reply", () => {
    const user = { id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] };
    const reply = { id: "a1", role: "assistant" as const, parts: [{ type: "text" as const, text: "done" }] };
    mocks.chat.messages = [user, reply];
    const { rerender } = render(<ThreadChat {...props} initialMessages={[user, reply]} />);

    rerender(<ThreadChat
      {...props}
      currentRunId="run-next"
      initialMessages={[user, reply, { id: "u2", role: "user", parts: [{ type: "text", text: "more" }] }, { id: "a2", role: "assistant", parts: [] }]}
    />);
    expect(mocks.chat.resumeStream).toHaveBeenCalledOnce();
  });

  it("resumes a new run while the display still falls back to the previous reply", () => {
    const user = { id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] };
    const reply = { id: "a1", role: "assistant" as const, parts: [{ type: "text" as const, text: "done" }] };
    mocks.chat.messages = [user, reply];
    const { rerender } = render(<ThreadChat {...props} initialMessages={[user, reply]} />);

    rerender(<ThreadChat {...props} currentRunId="run-hydrating" initialMessages={[user, reply]} lastReplyPersisted={false} />);
    expect(mocks.chat.resumeStream).toHaveBeenCalledOnce();
  });

  it("rebuilds a still-running turn from its stream even though progress was already saved", () => {
    const user = { id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] };
    const partial = { id: "a1", role: "assistant" as const, parts: [{ type: "text" as const, text: "Working on" }] };
    mocks.chat.messages = [user, partial];
    const running = { harnessPrompt: { promptId: "prompt-1", assistantMessageId: "a1", runId: "run-live" } } as unknown as Doc<"threads">;
    render(<ThreadChat {...props} thread={running} currentRunId="run-live" initialMessages={[user, partial]} lastReplyPersisted />);

    expect(mocks.chat.resumeStream).toHaveBeenCalledOnce();
    const update = mocks.chat.setMessages.mock.calls.at(-1)?.[0] as (messages: UIMessage[]) => UIMessage[];
    expect(update([user, partial])).toEqual([user, { ...partial, parts: [] }]);
  });

  it("leaves a settled reply alone when its run id is still on the thread", () => {
    const user = { id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] };
    const reply = { id: "a1", role: "assistant" as const, parts: [{ type: "text" as const, text: "done" }] };
    mocks.chat.messages = [user, reply];
    render(<ThreadChat {...props} currentRunId="run-old" initialMessages={[user, reply]} lastReplyPersisted />);
    expect(mocks.chat.resumeStream).not.toHaveBeenCalled();
  });

  it("shows failing PR CI checks above the composer and feeds them into the thread on click", async () => {
    const threadWithFailingCi = {
      pullRequestNumber: 42,
      gitStatus: {
        isRepo: true,
        detachedHead: false,
        baseBranch: "main",
        hasWorkingTreeChanges: false,
        changedFiles: [],
        changedFilesTruncated: false,
        hasRemote: true,
        hasUpstream: true,
        remoteStatus: "available" as const,
        aheadCount: 0,
        behindCount: 0,
        aheadOfBaseCount: 1,
        diverged: false,
        kind: "synchronized" as const,
        checkedAt: 10_000,
        pullRequest: {
          number: 42,
          title: "Fix retry",
          url: "https://github.com/acme/widget/pull/42",
          state: "open" as const,
          draft: false,
          headSha: "a".repeat(40),
          checks: {
            headSha: "a".repeat(40),
            total: 3,
            passed: 1,
            failed: 2,
            pending: 0,
            neutral: 0,
            truncated: false,
            failedNames: ["lint", "test"],
          },
        },
      },
    } as unknown as Doc<"threads">;

    render(<ThreadChat {...props} thread={threadWithFailingCi} />);
    expect(screen.getByText("CI failed on PR #42")).toBeTruthy();
    expect(screen.getByText("lint, test")).toBeTruthy();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Fix CI" })));
    expect(mocks.chat.sendMessage).toHaveBeenCalledWith({
      text: "Investigate and fix the failing CI checks on PR #42: lint, test.",
    });
    expect(screen.queryByText("CI failed on PR #42")).toBeNull();
  });

  it("updates the CI failure banner when live pull request checks transition", () => {
    const headSha = "b".repeat(40);
    const threadWithPendingCi = {
      pullRequestNumber: 42,
      gitStatus: {
        isRepo: true,
        detachedHead: false,
        baseBranch: "main",
        hasWorkingTreeChanges: false,
        changedFiles: [],
        changedFilesTruncated: false,
        hasRemote: true,
        hasUpstream: true,
        remoteStatus: "available" as const,
        aheadCount: 0,
        behindCount: 0,
        aheadOfBaseCount: 1,
        diverged: false,
        kind: "synchronized" as const,
        checkedAt: 10_000,
        pullRequest: {
          number: 42,
          title: "Fix retry",
          url: "https://github.com/acme/widget/pull/42",
          state: "open" as const,
          draft: false,
          headSha,
          checks: {
            headSha,
            total: 1,
            passed: 0,
            failed: 0,
            pending: 1,
            neutral: 0,
            truncated: false,
            failedNames: [],
          },
        },
      },
    } as unknown as Doc<"threads">;

    const { rerender } = render(<ThreadChat {...props} thread={threadWithPendingCi} />);
    expect(screen.queryByText("CI failed on PR #42")).toBeNull();

    mocks.pullRequestChecks.data = {
      headSha,
      truncated: false,
      checks: [{ id: "check:1", name: "typecheck", status: "failure", description: "failure", url: null }],
    };
    rerender(<ThreadChat {...props} thread={threadWithPendingCi} />);
    expect(screen.getByText("CI failed on PR #42")).toBeTruthy();
    expect(screen.getByText("typecheck")).toBeTruthy();

    mocks.pullRequestChecks.data = {
      headSha,
      truncated: false,
      checks: [{ id: "check:1", name: "typecheck", status: "success", description: "success", url: null }],
    };
    rerender(<ThreadChat {...props} thread={threadWithPendingCi} />);
    expect(screen.queryByText("CI failed on PR #42")).toBeNull();
  });
});

describe("ThreadChat follow-ups while the agent runs", () => {
  const composer = () => screen.getByLabelText("Composer");
  const pressEnter = (init: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {}) =>
    act(async () => { fireEvent.keyDown(composer(), { key: "Enter", ...init }); });
  const queuedText = () => screen.getByRole("region", { name: "Queued messages" }).textContent;

  it("queues Enter and Alt+Enter while the agent works and sends them in order as runs end", async () => {
    mocks.chat.status = "streaming";
    let finishFirst = () => {};
    mocks.chat.sendMessage = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = resolve; }))
      .mockResolvedValue(undefined);
    const { rerender } = render(<ThreadChat {...props} />);

    mocks.composerText = "First";
    await pressEnter();
    mocks.composerText = "Second";
    await pressEnter({ altKey: true });
    expect(mocks.chat.sendMessage).not.toHaveBeenCalled();
    expect(mocks.chat.stop).not.toHaveBeenCalled();
    expect(queuedText()).toContain("First");
    expect(queuedText()).toContain("Second");

    mocks.chat.status = "ready";
    await act(async () => rerender(<ThreadChat {...props} />));
    expect(mocks.chat.sendMessage).toHaveBeenCalledExactlyOnceWith({ text: "First" });
    expect(queuedText()).not.toContain("First");

    mocks.chat.status = "ready";
    await act(async () => rerender(<ThreadChat {...props} />));
    expect(mocks.chat.sendMessage).toHaveBeenCalledOnce();

    await act(async () => finishFirst());
    expect(mocks.chat.sendMessage).toHaveBeenLastCalledWith({ text: "Second" });
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();
  });

  it("waits for a server-side run before sending a queued follow-up", async () => {
    const { rerender } = render(<ThreadChat {...props} currentRunId="autopilot-run" />);

    await pressEnter();
    expect(mocks.chat.sendMessage).not.toHaveBeenCalled();
    expect(queuedText()).toContain("Follow up");

    await act(async () => rerender(<ThreadChat {...props} />));
    expect(mocks.chat.sendMessage).toHaveBeenCalledExactlyOnceWith({ text: "Follow up" });
  });

  it("interrupts with Ctrl/Cmd+Enter and sends the message ahead of the queue", async () => {
    mocks.chat.status = "streaming";
    const { rerender } = render(<ThreadChat {...props} />);
    mocks.composerText = "Later";
    await pressEnter();

    mocks.composerText = "Stop and do this";
    await pressEnter({ metaKey: true });
    expect(mocks.chat.stop).toHaveBeenCalledOnce();

    mocks.chat.status = "ready";
    await act(async () => rerender(<ThreadChat {...props} />));
    expect(mocks.chat.sendMessage.mock.calls).toEqual([[{ text: "Stop and do this" }], [{ text: "Later" }]]);
  });

  it("follows the configured mid-run behavior for each Enter shortcut", async () => {
    mocks.keyBehaviors = { enterBehavior: "newline", modEnterBehavior: "queue", altEnterBehavior: "interrupt" };
    mocks.chat.status = "streaming";
    const { rerender } = render(<ThreadChat {...props} />);
    expect(screen.getByRole("textbox", { name: "Composer" }).getAttribute("placeholder"))
      .toBe("Write a follow-up · Ctrl/⌘+Enter to queue · Alt/⌥+Enter to interrupt");

    await pressEnter();
    expect(mocks.textSetInput).toHaveBeenCalledWith("\n");
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();

    mocks.composerText = "Later";
    await pressEnter({ ctrlKey: true });
    expect(mocks.chat.stop).not.toHaveBeenCalled();

    mocks.composerText = "Now";
    await pressEnter({ altKey: true });
    expect(mocks.chat.stop).toHaveBeenCalledOnce();

    mocks.chat.status = "ready";
    await act(async () => rerender(<ThreadChat {...props} />));
    expect(mocks.chat.sendMessage.mock.calls).toEqual([[{ text: "Now" }], [{ text: "Later" }]]);
  });

  it("does not stop the agent when Ctrl/Cmd+Enter has nothing to send", async () => {
    mocks.chat.status = "streaming";
    render(<ThreadChat {...props} />);
    mocks.composerText = "  ";
    await pressEnter({ ctrlKey: true });
    expect(mocks.chat.stop).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();
  });

  it("sends a queued message now, discards one, and returns one to the composer", async () => {
    mocks.chat.status = "streaming";
    const { rerender } = render(<ThreadChat {...props} />);
    for (const text of ["First", "Second", "Third"]) {
      mocks.composerText = text;
      await pressEnter();
    }

    const [, discardSecond] = screen.getAllByRole("button", { name: "Discard queued message" });
    fireEvent.click(discardSecond!);
    const [, editThird] = screen.getAllByRole("button", { name: "Edit queued message" });
    fireEvent.click(editThird!);
    expect(mocks.composer.textInput.setInput).toHaveBeenCalledWith("Third");
    expect(mocks.composer.attachments.restore).toHaveBeenCalledWith([]);

    fireEvent.click(screen.getByRole("button", { name: "Send queued message now" }));
    expect(mocks.chat.stop).toHaveBeenCalledOnce();

    mocks.chat.status = "ready";
    await act(async () => rerender(<ThreadChat {...props} />));
    expect(mocks.chat.sendMessage).toHaveBeenCalledExactlyOnceWith({ text: "First" });
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();
  });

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

  it("holds queued messages after a failed run instead of sending them into the same failure", async () => {
    mocks.chat.status = "streaming";
    const { rerender } = render(<ThreadChat {...props} />);
    await pressEnter();

    mocks.chat.status = "error";
    await act(async () => rerender(<ThreadChat {...props} />));
    expect(mocks.chat.sendMessage).not.toHaveBeenCalled();
    expect(queuedText()).toContain("The last run failed");

    fireEvent.click(screen.getByRole("button", { name: "Send queued message now" }));
    expect(mocks.chat.clearError).toHaveBeenCalled();
    mocks.chat.status = "ready";
    await act(async () => rerender(<ThreadChat {...props} />));
    expect(mocks.chat.sendMessage).toHaveBeenCalledExactlyOnceWith({ text: "Follow up" });
  });

  it("lets an interrupt overtake a message whose images are still uploading", async () => {
    const image = { type: "file", mediaType: "image/png", url: "data:image/png;base64,AA==" };
    let finishUpload = (_files: unknown[]) => {};
    mocks.resolveImages.mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve; }));
    render(<ThreadChat {...props} />);

    mocks.composerText = "With screenshot";
    mocks.composerFiles = [image];
    await pressEnter();
    expect(mocks.resolveImages).toHaveBeenCalledOnce();

    mocks.composerText = "Urgent";
    mocks.composerFiles = [];
    await pressEnter({ metaKey: true });
    expect(mocks.chat.stop).not.toHaveBeenCalled();

    await act(async () => finishUpload([image]));
    expect(mocks.chat.sendMessage.mock.calls).toEqual([[{ text: "Urgent" }], [{ text: "With screenshot", files: [image] }]]);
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

  it("sends immediately in every mode when the agent is idle", async () => {
    render(<ThreadChat {...props} />);
    await pressEnter({ ctrlKey: true });
    expect(mocks.chat.stop).not.toHaveBeenCalled();
    expect(mocks.chat.sendMessage).toHaveBeenCalledExactlyOnceWith({ text: "Follow up" });
  });
});
