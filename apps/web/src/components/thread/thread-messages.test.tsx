// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { UIMessage } from "ai";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EarlierMessages } from "#/lib/thread-messages-query";

const preferences = vi.hoisted(() => ({ scrollMessagesToTop: false }));

vi.mock("#/lib/user-preferences", () => ({
  useUserPreferences: () => ({ preferences, loaded: true, update: vi.fn() }),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ params, children }: { params: { projectId: string; threadId: string }; children: ReactNode }) => (
    <a href={`/project/${params.projectId}/thread/${params.threadId}`}>{children}</a>
  ),
}));

import { ThreadMessages } from "./thread-messages";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  preferences.scrollMessagesToTop = false;
});

const tool = (id: string) => ({
  type: "dynamic-tool",
  toolName: "bash",
  toolCallId: id,
  state: "output-available",
  input: { command: "pnpm test" },
  output: "ok",
}) as const;

const turn: UIMessage[] = [
  { id: "user-1", role: "user", parts: [{ type: "text", text: "Clean up the branch" }] },
  {
    id: "assistant-1",
    role: "assistant",
    parts: [
      { type: "text", text: "I'll read the diff first." },
      tool("call-1"),
      { type: "text", text: "The checks pass. I'll commit it." },
      tool("call-2"),
      { type: "text", text: "I removed 51 lines and pushed the result." },
    ],
  },
];

function renderTurn(messages: UIMessage[], activeAssistantMessageId?: string) {
  render(
    <ThreadMessages
      messages={messages}
      ready
      awaitingAgentResponse={false}
      activeAssistantMessageId={activeAssistantMessageId}
      onSubmitMessage={() => {}}
      diffEntries={[]}
      workspaceChangedFiles={[]}
    />,
  );
}

describe("ThreadMessages progress notes", () => {
  it("keeps only the final reply in view and moves earlier notes into the run steps", () => {
    renderTurn(turn);
    expect(screen.queryByText("I'll read the diff first.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Toggle run details/ }));
    expect(document.body.textContent).toMatch(
      /read the diff first\..*Ran.*pnpm test.*The checks pass\..*Ran.*pnpm test.*I removed 51 lines/s,
    );
  });

  it("keeps the latest note in view while a tool runs after it", () => {
    const running = turn.map((message) => message.id === "assistant-1"
      ? { ...message, parts: [...message.parts.slice(0, 4), { type: "text" as const, text: "", state: "streaming" as const }] }
      : message);
    renderTurn(running, "assistant-1");

    expect(screen.getByText("The checks pass. I'll commit it.")).toBeTruthy();
    expect(screen.queryByText("I'll read the diff first.")).toBeNull();
  });
});

describe("ThreadMessages earlier history", () => {
  const chat = (messages: UIMessage[], earlierMessages?: EarlierMessages) => (
    <ThreadMessages
      messages={messages}
      earlierMessages={earlierMessages}
      ready
      awaitingAgentResponse={false}
      onSubmitMessage={() => {}}
      diffEntries={[]}
      workspaceChangedFiles={[]}
    />
  );
  const earlier: UIMessage = { id: "user-0", role: "user", parts: [{ type: "text", text: "Earlier request" }] };
  const later: UIMessage = { id: "user-2", role: "user", parts: [{ type: "text", text: "Next request" }] };
  const animates = (text: string) =>
    !screen.getByText(text).closest('[data-slot="message"]')!.classList.contains("animate-none!");

  it("puts older messages in as the scroller's first items without replaying entry animations", () => {
    const { rerender, container } = render(chat(turn));
    const firstItem = () => container.querySelector('[data-slot="conversation-viewport"] > * > *');
    expect(firstItem()?.getAttribute("data-message-id")).toBe("user-1");

    rerender(chat([earlier, ...turn, later]));
    expect(firstItem()?.getAttribute("data-message-id")).toBe("user-0");
    expect(animates("Earlier request")).toBe(false);
    expect(animates("Clean up the branch")).toBe(false);
    expect(animates("Next request")).toBe(true);
  });

  it("says at the top that earlier messages are on their way only while a saved copy waits for them", () => {
    const loading = { more: true, loading: true, failed: false, load: vi.fn() };
    const { rerender, container } = render(chat(turn, loading));
    const room = () => container.querySelector("[data-slot=waited-above]");
    expect(screen.queryByText("Loading earlier messages")).toBeNull();
    expect(room()).toBeNull();
    rerender(chat(turn, { ...loading, waiting: true }));
    expect(screen.getByText("Loading earlier messages")).toBeTruthy();
    expect(room()).not.toBeNull();
    rerender(chat(turn, { ...loading, waiting: true, failed: true }));
    expect(screen.queryByText("Loading earlier messages")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Could not load earlier messages/ }));
    expect(loading.load).toHaveBeenCalledOnce();
    rerender(chat(turn, loading));
    expect(room()).not.toBeNull();
    rerender(chat([earlier, ...turn]));
    expect(room()).toBeNull();
  });

  const layOutMessages = (viewport: Element) => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const index = [...viewport.querySelectorAll("[data-message-id]")].indexOf(this);
      return new DOMRect(0, index * 100 - viewport.scrollTop, 100, index < 0 ? 0 : 100);
    });
  };

  it("keeps the message being read in place when older ones appear above it, before any scrolling", () => {
    preferences.scrollMessagesToTop = true;
    const { rerender, container } = render(chat(turn));
    const viewport = container.querySelector('[data-slot="conversation-viewport"]')!;
    layOutMessages(viewport);

    rerender(chat([earlier, ...turn]));
    expect(viewport.scrollTop).toBe(100);
  });

  it("stays pinned to the end when following and older messages appear above", () => {
    const { rerender, container } = render(chat(turn));
    const viewport = container.querySelector('[data-slot="conversation-viewport"]')!;
    layOutMessages(viewport);
    vi.spyOn(viewport, "scrollHeight", "get").mockImplementation(() =>
      viewport.querySelectorAll("[data-message-id]").length > turn.length ? 900 : 300);
    vi.spyOn(viewport, "clientHeight", "get").mockReturnValue(300);
    const scrollTo = vi.fn();
    viewport.scrollTo = scrollTo;

    rerender(chat([earlier, ...turn]));
    expect(scrollTo).toHaveBeenCalledWith({ top: 600, behavior: "auto" });
  });

  it("draws only the latest turn at first, and older ones once the reader gets near them", () => {
    const approached: Array<() => void> = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private readonly callback: (entries: Array<{ isIntersecting: boolean; target: Element }>) => void) {}
      observe(target: Element) {
        approached.push(() => this.callback([{ isIntersecting: true, target }]));
      }
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(900);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(300);
    Element.prototype.scrollTo = () => {};
    const shown = () => [...container.querySelectorAll("[data-message-id]")].map((item) => item.getAttribute("data-message-id"));
    const { container } = render(chat([earlier, ...turn]));
    expect(shown()).toEqual(["user-1", "assistant-1"]);

    act(() => approached.forEach((approach) => approach()));
    expect(shown()).toEqual(["user-0", "user-1", "assistant-1"]);
    vi.unstubAllGlobals();
  });
});

describe("ThreadMessages sending a prompt", () => {
  const chat = (messages: UIMessage[], awaitingAgentResponse: boolean) => (
    <ThreadMessages
      messages={messages}
      ready
      awaitingAgentResponse={awaitingAgentResponse}
      onSubmitMessage={() => {}}
      diffEntries={[]}
      workspaceChangedFiles={[]}
    />
  );
  const sent: UIMessage = { id: "user-2", role: "user", parts: [{ type: "text", text: "Next request" }] };
  const reply: UIMessage = { id: "assistant-2", role: "assistant", parts: [{ type: "text", text: "On it." }] };

  it("brings the new prompt to the top instead of jumping back to the first message", async () => {
    preferences.scrollMessagesToTop = true;
    const { rerender, container } = render(chat(turn, false));
    const viewport = container.querySelector<HTMLElement>('[data-slot="conversation-viewport"]')!;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this === viewport) return new DOMRect(0, 0, 100, 300);
      const index = [...viewport.querySelectorAll("[data-message-id]")].indexOf(this);
      return new DOMRect(0, index * 100 - viewport.scrollTop, 100, index < 0 ? 0 : 100);
    });
    vi.spyOn(viewport, "clientHeight", "get").mockReturnValue(300);
    viewport.scrollTop = 150;
    const scrolledTo: Array<number | undefined> = [];
    viewport.scrollTo = ((options: ScrollToOptions) => scrolledTo.push(options.top)) as typeof viewport.scrollTo;

    const settle = () => act(async () => {});
    rerender(chat([...turn, sent], true));
    await settle();
    expect(scrolledTo).toEqual([200 - 64]);
    rerender(chat([...turn, sent, reply], false));
    await settle();

    expect(scrolledTo).toEqual([200 - 64]);
  });
});

describe("forking from a reply", () => {
  const renderFork = (props: Partial<Parameters<typeof ThreadMessages>[0]>) => render(
    <ThreadMessages
      messages={turn}
      ready
      awaitingAgentResponse={false}
      onSubmitMessage={() => {}}
      diffEntries={[]}
      workspaceChangedFiles={[]}
      {...props}
    />,
  );

  it("forks at the reply that was clicked, and says when that failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onForkReply = vi.fn(async () => Promise.reject(new Error("offline")));
    renderFork({ onForkReply });
    fireEvent.click(screen.getByRole("button", { name: "Fork from this reply" }));
    expect(onForkReply).toHaveBeenCalledExactlyOnceWith("assistant-1");
    expect((await screen.findByRole("alert")).textContent).toContain("Could not fork this thread");
  });

  it("offers no fork for a reply that is still running", () => {
    renderFork({ onForkReply: vi.fn(), activeAssistantMessageId: "assistant-1" });
    expect(screen.queryByRole("button", { name: "Fork from this reply" })).toBeNull();
  });

  it("links back to the source after the last copied reply", () => {
    renderFork({ forkedFrom: { projectId: "project-1", threadId: "source", messageId: "assistant-1" } });
    expect(screen.getByRole("link", { name: "this thread" }).getAttribute("href")).toBe("/project/project-1/thread/source");
  });
});
