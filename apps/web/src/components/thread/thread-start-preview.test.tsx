// @vitest-environment jsdom

import { SidebarProvider } from "@autopr/ui/components/sidebar";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { UIMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("#/lib/user-preferences", () => ({
  useUserPreferences: () => ({
    preferences: { scrollMessagesToTop: false },
    loaded: true,
    update: vi.fn(),
  }),
}));

import { ThreadMessages } from "./thread-messages";
import { ThreadStartPreview } from "./thread-start-preview";

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const renderPreview = (ui: React.ReactNode) => render(<SidebarProvider>{ui}</SidebarProvider>);

describe("ThreadStartPreview", () => {
  it("renders prompt lists and inline code through the thread Markdown renderer", async () => {
    renderPreview(<ThreadStartPreview prompt={"- Check `git status`\n- Run tests"} />);
    expect(await screen.findAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("git status").tagName).toBe("CODE");
  });

  it("renders prompt text, header, and ticking awaiting indicator", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

    renderPreview(
      <ThreadStartPreview
        header="New thread"
        prompt={"First paragraph\n\nSecond paragraph"}
      />,
    );

    await act(async () => {});
    expect(screen.getByText("New thread")).toBeTruthy();
    expect(screen.getByText("First paragraph")).toBeTruthy();
    expect(screen.getByText("Second paragraph")).toBeTruthy();
    const indicator = screen.getByRole("status", { name: "Agent is thinking" });
    expect(indicator.textContent).toContain("Thinking");
    expect(indicator.textContent).toContain("0s");

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(indicator.textContent).toContain("3s");

    const textarea = screen.getByRole("textbox", { name: "Follow-up prompt" }) as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
  });

  it("copies the prompt text from the user message copy button", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    renderPreview(<ThreadStartPreview prompt="  Audit the bundle size  " />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
    });

    expect(writeText).toHaveBeenCalledWith("Audit the bundle size");
  });

  it("renders empty loading shell without prompt or thinking indicator when no prompt is given", () => {
    const { container } = renderPreview(<ThreadStartPreview />);

    expect(container.querySelector('[data-message-id="thread-start-prompt"]')).toBeNull();
    expect(screen.queryByRole("status", { name: "Agent is thinking" })).toBeNull();
    const textarea = screen.getByRole("textbox", { name: "Follow-up prompt" }) as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(false);
  });

  it("renders image, video, and file attachments", () => {
    renderPreview(
      <ThreadStartPreview
        prompt="Inspect these assets"
        attachments={[
          { id: "img-1", filename: "shot.png", mediaType: "image/png", url: "https://example.com/shot.png" },
          { id: "vid-1", filename: "demo.mp4", mediaType: "video/mp4", url: "https://example.com/demo.mp4", size: 2 * 1024 * 1024 },
          { id: "doc-1", filename: "trace.txt", mediaType: "text/plain", url: "https://example.com/trace.txt" },
        ]}
      />,
    );

    const img = screen.getByAltText("shot.png") as HTMLImageElement;
    expect(img.src).toBe("https://example.com/shot.png");
    expect(screen.getByRole("button", { name: "Open image preview" })).toBeTruthy();

    expect(screen.getByRole("button", { name: "Play demo.mp4" })).toBeTruthy();
    expect(screen.getByText("demo.mp4")).toBeTruthy();
    expect(screen.getByText("2 MB · MP4")).toBeTruthy();

    const fileLink = screen.getByRole("link", { name: "trace.txt" }) as HTMLAnchorElement;
    expect(fileLink.href).toBe("https://example.com/trace.txt");
  });

  it("renders attachment-only previews without an empty text bubble", () => {
    const { container } = renderPreview(
      <ThreadStartPreview
        attachments={[
          { id: "img-only", filename: "only.png", mediaType: "image/png", url: "https://example.com/only.png" },
        ]}
      />,
    );

    expect(screen.getByAltText("only.png")).toBeTruthy();
    expect(container.querySelector(".bg-foreground\\/\\[0\\.06\\]")).toBeNull();
    expect(screen.getByRole("status", { name: "Agent is thinking" })).toBeTruthy();
  });

  it("matches ThreadMessages initialPrompt layout, classes, and awaiting indicator", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const startedAt = Date.now();

    const preview = renderPreview(<ThreadStartPreview prompt="Fix the login bug" />);
    await act(async () => {});
    const previewMessage = preview.container.querySelector('[data-slot="message"]')!;
    const previewContent = preview.container.querySelector('[data-slot="message-content"]')!;
    const previewBubble = preview.getByText("Fix the login bug").closest(".rounded-\\[var\\(--radius-xl\\)\\]")!;
    const previewIndicator = preview.getByRole("status", { name: "Agent is thinking" });
    const previewSnapshot = {
      messageId: preview.container.querySelector("[data-message-id]")?.getAttribute("data-message-id"),
      role: previewMessage.getAttribute("data-role"),
      align: previewMessage.getAttribute("data-align"),
      messageClass: previewMessage.className,
      contentClass: previewContent.className,
      bubbleClass: previewBubble.className,
      indicatorText: previewIndicator.textContent,
      copyLabel: preview.getByRole("button", { name: "Copy message" }).getAttribute("aria-label"),
    };
    preview.unmount();

    const messages = render(
      <ThreadMessages
        messages={[]}
        ready={false}
        initialPrompt="Fix the login bug"
        awaitingAgentResponse
        activeRunStartedAt={startedAt}
        onSubmitMessage={() => undefined}
        diffEntries={[]}
        workspaceChangedFiles={[]}
      />,
    );
    const actualMessage = messages.container.querySelector('[data-slot="message"]')!;
    const actualContent = messages.container.querySelector('[data-slot="message-content"]')!;
    const actualBubble = messages.getByText("Fix the login bug").closest(".rounded-\\[var\\(--radius-xl\\)\\]")!;
    const actualIndicator = messages.getByRole("status", { name: "Agent is thinking" });

    expect(previewSnapshot).toEqual({
      messageId: messages.container.querySelector("[data-message-id]")?.getAttribute("data-message-id"),
      role: actualMessage.getAttribute("data-role"),
      align: actualMessage.getAttribute("data-align"),
      messageClass: actualMessage.className,
      contentClass: actualContent.className,
      bubbleClass: actualBubble.className,
      indicatorText: actualIndicator.textContent,
      copyLabel: messages.getByRole("button", { name: "Copy message" }).getAttribute("aria-label"),
    });
  });

  it("matches ThreadMessages attachment preview markup for images and videos", () => {
    const preview = renderPreview(
      <ThreadStartPreview
        prompt="Check this"
        attachments={[
          { id: "a1", filename: "ui.png", mediaType: "image/png", url: "https://example.com/ui.png" },
          { id: "a2", filename: "clip.mp4", mediaType: "video/mp4", url: "https://example.com/clip.mp4", size: 512 * 1024 },
        ]}
      />,
    );
    const previewContainerClass = preview.getByRole("button", { name: "Open image preview" }).parentElement!.className;
    const previewVideoText = preview.getByRole("button", { name: "Play clip.mp4" }).textContent;
    const previewImgClass = preview.getByAltText("ui.png").className;
    preview.unmount();

    const userMessage: UIMessage = {
      id: "user-1",
      role: "user",
      parts: [
        { type: "file", filename: "ui.png", mediaType: "image/png", url: "https://example.com/ui.png" },
        {
          type: "file",
          filename: "clip.mp4",
          mediaType: "video/mp4",
          url: "https://example.com/clip.mp4",
          providerMetadata: { autopr: { size: 512 * 1024 } },
        },
        { type: "text", text: "Check this" },
      ],
    };
    const messages = render(
      <ThreadMessages
        messages={[userMessage]}
        ready
        awaitingAgentResponse={false}
        onSubmitMessage={() => undefined}
        diffEntries={[]}
        workspaceChangedFiles={[]}
      />,
    );

    expect(previewContainerClass).toBe(
      messages.getByRole("button", { name: "Open image preview" }).parentElement!.className,
    );
    expect(previewVideoText).toBe(messages.getByRole("button", { name: "Play clip.mp4" }).textContent);
    expect(previewImgClass).toBe(messages.getByAltText("ui.png").className);
  });
});
