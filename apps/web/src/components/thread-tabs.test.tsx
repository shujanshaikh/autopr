// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const navigate = vi.fn();
let onNewThreadRoute = false;

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
  useMatchRoute: () => () => onNewThreadRoute,
}));

const { ThreadTabs } = await import("./thread-tabs");
type TabsProps = Parameters<typeof ThreadTabs>[0];

const projects = [{ projectId: "p1", repoFullName: "acme/web" }] as unknown as NonNullable<TabsProps["projects"]>;
const threads = [
  { threadId: "a", projectId: "p1", title: "Assess workspace shots" },
  { threadId: "b", projectId: "p1", title: "Fix the composer" },
] as unknown as NonNullable<TabsProps["threads"]>;

beforeEach(() => {
  window.localStorage.clear();
  onNewThreadRoute = false;
});

afterEach(() => {
  cleanup();
  navigate.mockClear();
});

describe("ThreadTabs", () => {
  it("opens a tab per visited thread and remembers them", () => {
    const { rerender } = render(<ThreadTabs projects={projects} threads={threads} activeProjectId="p1" activeThreadId="a" />);
    rerender(<ThreadTabs projects={projects} threads={threads} activeProjectId="p1" activeThreadId="b" />);

    expect(screen.getByRole("button", { name: "Assess workspace shots" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fix the composer" }).getAttribute("aria-current")).toBe("page");
    expect(JSON.parse(window.localStorage.getItem("autopr.threadTabs") ?? "[]")).toHaveLength(2);
  });

  it("marks a working thread with a static dot instead of an animation", () => {
    const live = [{ ...threads[0], isLive: true }, threads[1]] as unknown as NonNullable<TabsProps["threads"]>;
    const { container } = render(<ThreadTabs projects={projects} threads={live} activeProjectId="p1" activeThreadId="a" />);

    expect(screen.getByLabelText("Working")).toBeTruthy();
    expect(container.querySelector(".animate-spin")).toBeNull();
  });

  it("closing the active tab moves to its neighbour, and the last one to a new thread", () => {
    const { rerender } = render(<ThreadTabs projects={projects} threads={threads} activeProjectId="p1" activeThreadId="a" />);
    rerender(<ThreadTabs projects={projects} threads={threads} activeProjectId="p1" activeThreadId="b" />);

    fireEvent.click(screen.getByRole("button", { name: "Close Fix the composer" }));
    expect(navigate).toHaveBeenLastCalledWith({
      to: "/project/$projectId/thread/$threadId",
      params: { projectId: "p1", threadId: "a" },
    });

    rerender(<ThreadTabs projects={projects} threads={threads} activeProjectId="p1" activeThreadId="a" />);
    fireEvent.click(screen.getByRole("button", { name: "Close Assess workspace shots" }));
    expect(navigate).toHaveBeenLastCalledWith({ to: "/project/$projectId", params: { projectId: "p1" } });
  });

  it("shows a New thread tab on the new-thread screen and opens one from the plus button", () => {
    onNewThreadRoute = true;
    render(<ThreadTabs projects={projects} threads={threads} activeProjectId="p1" />);

    expect(screen.getByText("New thread")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "New thread tab" }));
    expect(navigate).toHaveBeenCalledWith({ to: "/project/$projectId", params: { projectId: "p1" } });
  });
});
