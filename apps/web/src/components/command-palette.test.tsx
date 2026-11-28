// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CommandPalette } from "./command-palette";

const threads = [
  { threadId: "t1", title: "Fix flaky checkout test", projectLabel: "web" },
  { threadId: "t2", title: "Ship dark mode tokens", projectLabel: "web" },
];

function renderPalette(overrides: Partial<Parameters<typeof CommandPalette>[0]> = {}) {
  const props = {
    open: true,
    onOpenChange: vi.fn(),
    threads,
    canStartThread: true,
    onOpenThread: vi.fn(),
    onNewThread: vi.fn(),
    onOpenSettings: vi.fn(),
    ...overrides,
  };
  render(<CommandPalette {...props} />);
  return props;
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CommandPalette", () => {
  it("filters threads and opens the chosen one", () => {
    const props = renderPalette();
    const input = screen.getByPlaceholderText("Search threads and actions…");
    fireEvent.change(input, { target: { value: "dark mode" } });
    expect(screen.queryByText("Fix flaky checkout test")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onOpenThread).toHaveBeenCalledWith("t2");
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("matches titles and repos, not hidden thread ids", () => {
    renderPalette({ threads: [{ threadId: "db71-aa", title: "Fix flaky checkout test", projectLabel: "web" }] });
    const input = screen.getByPlaceholderText("Search threads and actions…");
    fireEvent.change(input, { target: { value: "db" } });
    expect(screen.queryByText("Fix flaky checkout test")).toBeNull();
    fireEvent.change(input, { target: { value: "checkout web" } });
    expect(screen.getByText("Fix flaky checkout test")).toBeTruthy();
  });

  it("ranks an exact title above a partial match", () => {
    const props = renderPalette({ threads: [
      { threadId: "a", title: "Fix build", projectLabel: "web" },
      { threadId: "b", title: "Build", projectLabel: "web" },
    ] });
    const input = screen.getByPlaceholderText("Search threads and actions…");
    fireEvent.change(input, { target: { value: "build" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onOpenThread).toHaveBeenCalledWith("b");
  });

  it("turns the typed text into a new thread with Tab", () => {
    const props = renderPalette();
    const input = screen.getByPlaceholderText("Search threads and actions…");
    fireEvent.change(input, { target: { value: "  Add retry to the webhook  " } });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(props.onNewThread).toHaveBeenCalledWith("Add retry to the webhook");
  });

  it("runs actions and leaves Tab alone without a project or text", () => {
    const props = renderPalette({ canStartThread: false });
    const input = screen.getByPlaceholderText("Search threads and actions…");
    fireEvent.change(input, { target: { value: "anything" } });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(props.onNewThread).not.toHaveBeenCalled();
    expect(screen.queryByText("New thread")).toBeNull();
    fireEvent.change(input, { target: { value: "settings" } });
    fireEvent.click(screen.getByText("Settings"));
    expect(props.onOpenSettings).toHaveBeenCalledOnce();
  });
});
