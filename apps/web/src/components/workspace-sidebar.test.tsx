// @vitest-environment jsdom

import { SidebarProvider } from "@autopr/ui/components/sidebar";
import { TooltipProvider } from "@autopr/ui/components/tooltip";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const navigate = vi.fn();
const preloadRoute = vi.fn(async () => undefined);
const convex = {
  prewarmQuery: vi.fn(),
  query: vi.fn(async () => []),
  action: vi.fn(async () => []),
};

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
  useRouter: () => ({ invalidate: vi.fn(), preloadRoute }),
  useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) => select({ location: { pathname: "/" } }),
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));
const mutation = vi.fn(async (_args: unknown) => null);
vi.mock("convex/react", () => ({ useMutation: () => mutation, useConvex: () => convex }));
vi.mock("#/components/auth/workos-user-button", () => ({ WorkOSUserButton: () => null }));
vi.mock("#/components/mode-toggle", () => ({ ModeToggle: () => null }));
const userPreferences = vi.hoisted(() => ({
  preferences: { sidebarPages: ["pulls"], sidebarPagesAtTop: false } as { sidebarPages: string[]; sidebarPagesAtTop: boolean },
}));
vi.mock("#/lib/user-preferences", () => ({
  useUserPreferences: () => ({ preferences: userPreferences.preferences, loaded: true, update: vi.fn() }),
}));

const { WorkspaceSidebar } = await import("./workspace-sidebar");
type SidebarProps = Parameters<typeof WorkspaceSidebar>[0];

const now = Date.now();
const projects = [
  { projectId: "p1", repoFullName: "acme/web", createdAt: 1, updatedAt: 1 },
] as unknown as NonNullable<SidebarProps["projects"]>;
const threads = [
  { threadId: "t-active", projectId: "p1", title: "Ship the composer", createdAt: now - 1_000, updatedAt: now - 1_000 },
  { threadId: "t-settled", projectId: "p1", title: "Old cleanup", createdAt: now - 10_000, updatedAt: now - 10_000, settledOverride: "settled", settledAt: now - 5_000 },
] as unknown as NonNullable<SidebarProps["threads"]>;

function sidebar(overrides: Partial<SidebarProps> = {}) {
  return (
    <TooltipProvider>
      <SidebarProvider>
        <WorkspaceSidebar
          projects={projects}
          threads={threads}
          onCreateProject={vi.fn()}
          onOpenSettings={vi.fn()}
          {...overrides}
        />
      </SidebarProvider>
    </TooltipProvider>
  );
}

function renderSidebar(overrides: Partial<SidebarProps> = {}) {
  return render(sidebar(overrides));
}

beforeEach(() => {
  window.matchMedia = (query: string) =>
    ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

afterEach(() => {
  cleanup();
  navigate.mockClear();
  mutation.mockClear();
});

describe("WorkspaceSidebar", () => {
  it("keeps search and new thread as header icons with no project filter", () => {
    renderSidebar();

    expect(screen.queryByRole("button", { name: "Select project" })).toBeNull();
    expect(screen.queryByRole("searchbox", { name: "Search threads" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Search threads" }));
    const search = screen.getByRole("searchbox", { name: "Search threads" });
    fireEvent.change(search, { target: { value: "nothing like this" } });
    expect(screen.queryByRole("button", { name: "Open thread Ship the composer" })).toBeNull();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "Search threads" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open thread Ship the composer" })).toBeTruthy();

    fireEvent.click(screen.getAllByRole("button", { name: "New thread" })[0]!);
    expect(navigate).toHaveBeenCalledWith({ to: "/project/$projectId", params: { projectId: "p1" } });
  });

  it("starts loading a thread when the pointer reaches its row", () => {
    renderSidebar();

    fireEvent.pointerEnter(screen.getByRole("button", { name: "Open thread Ship the composer" }));
    fireEvent.pointerEnter(screen.getByRole("button", { name: "Open thread Ship the composer" }));
    expect(convex.prewarmQuery.mock.calls.map(([options]) => options.args)).toEqual([
      { threadId: "t-active" },
      { threadId: "t-active" },
    ]);
    expect(convex.query).toHaveBeenCalledOnce();
    expect(preloadRoute).toHaveBeenCalledWith(expect.objectContaining({
      to: "/project/$projectId/thread/$threadId",
      params: expect.objectContaining({ threadId: "t-active" }),
    }));
  });

  it("keeps settled threads in a collapsed group until it is opened", () => {
    renderSidebar();

    const settledToggle = screen.getByRole("button", { name: /Settled\s*1/ });
    expect(settledToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: "Open thread Ship the composer" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open thread Old cleanup" })).toBeNull();

    fireEvent.click(settledToggle);
    expect(settledToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Open thread Old cleanup" })).toBeTruthy();

    fireEvent.click(settledToggle);
    expect(screen.queryByRole("button", { name: "Open thread Old cleanup" })).toBeNull();
  });

  it("skips collapsed settled threads in the number shortcuts", () => {
    renderSidebar();

    fireEvent.keyDown(window, { key: "2", metaKey: true });
    expect(navigate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Settled\s*1/ }));
    fireEvent.keyDown(window, { key: "2", metaKey: true });
    expect(navigate).toHaveBeenCalledWith({
      to: "/project/$projectId/thread/$threadId",
      params: { projectId: "p1", threadId: "t-settled" },
    });
  });

  it("starts a new thread from the Threads header", () => {
    renderSidebar();

    expect(screen.getByRole("heading", { name: /Threads/ })).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "New thread" }).at(-1)!);

    expect(navigate).toHaveBeenCalledWith({ to: "/project/$projectId", params: { projectId: "p1" } });
  });

  it("marks the open thread read when a finished run flags it unread, unless the user marked it unread", async () => {
    const unread = (unreadAt?: number) => [{ ...threads[0]!, unreadAt }] as NonNullable<SidebarProps["threads"]>;
    const { rerender } = renderSidebar({ threads: unread(), activeThreadId: "t-active" });
    expect(mutation).not.toHaveBeenCalled();

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    rerender(sidebar({ threads: unread(now), activeThreadId: "t-active" }));
    expect(mutation).not.toHaveBeenCalled();

    visibility.mockReturnValue("visible");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(mutation).toHaveBeenCalledExactlyOnceWith({ threadId: "t-active", unread: false, seenUnreadAt: now });
    visibility.mockRestore();

    rerender(sidebar({ threads: unread(), activeThreadId: "t-active" }));
    mutation.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Actions for Ship the composer" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Mark unread" }));
    expect(mutation).toHaveBeenCalledExactlyOnceWith({ threadId: "t-active", unread: true });
    rerender(sidebar({ threads: unread(now + 1), activeThreadId: "t-active" }));
    expect(mutation).toHaveBeenCalledOnce();
  });

  it("shows waiting, needs-you, and pull request check signals on idle rows", () => {
    renderSidebar({
      threads: [
        { ...threads[0]!, threadId: "t-wait", title: "Autopilot run", autopilot: { enabled: true, readiness: { status: "waiting", reason: "checks" } }, gitStatus: { checkedAt: 1, pullRequest: { number: 1, state: "open", draft: false, checks: { total: 2, passed: 1, failed: 0, pending: 1, truncated: false } } } },
        { ...threads[0]!, threadId: "t-needs", title: "Needs input", autopilot: { enabled: true, needsUser: true } },
        { ...threads[0]!, threadId: "t-fail", title: "Broken build", gitStatus: { checkedAt: 1, pullRequest: { number: 2, state: "open", draft: false, checks: { total: 2, passed: 1, failed: 1, pending: 0, truncated: false } } } },
        { ...threads[0]!, threadId: "t-ready", title: "Good to go", gitStatus: { checkedAt: 1, pullRequest: { number: 3, state: "open", draft: false, checks: { total: 2, passed: 2, failed: 0, pending: 0, truncated: false } } } },
      ] as unknown as NonNullable<SidebarProps["threads"]>,
    });
    const row = (title: string) => screen.getByRole("button", { name: `Open thread ${title}` }).closest("li")!.textContent;
    expect(row("Autopilot run")).toContain("Waiting");
    expect(row("Autopilot run")).toContain("Checks");
    expect(row("Needs input")).toContain("Needs you");
    expect(row("Broken build")).toContain("PR failing");
    expect(row("Good to go")).toContain("PR ready");
  });

  it("lists the chosen pages below threads, or above them when pages are at the top", () => {
    const onOpenSettings = vi.fn();
    userPreferences.preferences = { sidebarPages: ["usage", "drive"], sidebarPagesAtTop: false };
    const { rerender } = renderSidebar({ onOpenSettings });

    const pages = screen.getByRole("navigation", { name: "Pages" });
    const threadsHeading = screen.getByRole("heading", { name: /Threads/ });
    expect(pages.textContent).toBe("DriveUsage");
    expect(threadsHeading.compareDocumentPosition(pages) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(within(pages).getByRole("button", { name: "Drive" }));
    expect(onOpenSettings).toHaveBeenLastCalledWith("drive");

    userPreferences.preferences = { sidebarPages: ["pulls"], sidebarPagesAtTop: true };
    rerender(sidebar({ onOpenSettings }));
    const topPages = screen.getByRole("navigation", { name: "Pages" });
    expect(topPages.textContent).toBe("Pull requests");
    expect(threadsHeading.compareDocumentPosition(topPages) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();

    userPreferences.preferences = { sidebarPages: [], sidebarPagesAtTop: true };
    rerender(sidebar({ onOpenSettings }));
    expect(screen.queryByRole("navigation", { name: "Pages" })).toBeNull();
  });

  it("opens a new thread, settings, and steps or jumps between threads from the keyboard", () => {
    const onOpenSettings = vi.fn();
    renderSidebar({
      onOpenSettings,
      activeThreadId: "t-active",
      threads: [
        threads[0]!,
        { ...threads[0]!, threadId: "t-next", title: "Next one", createdAt: now - 2_000 },
      ] as NonNullable<SidebarProps["threads"]>,
    });

    fireEvent.keyDown(window, { key: "O", code: "KeyO", metaKey: true, shiftKey: true });
    expect(navigate).toHaveBeenLastCalledWith({ to: "/project/$projectId", params: { projectId: "p1" } });

    fireEvent.keyDown(window, { key: ",", code: "Comma", ctrlKey: true });
    expect(onOpenSettings).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", metaKey: true, altKey: true });
    expect(navigate).toHaveBeenLastCalledWith({
      to: "/project/$projectId/thread/$threadId",
      params: { projectId: "p1", threadId: "t-next" },
    });

    navigate.mockClear();
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", ctrlKey: true, altKey: true });
    expect(navigate).not.toHaveBeenCalled();

    const handled = new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", ctrlKey: true, altKey: true, cancelable: true });
    handled.preventDefault();
    window.dispatchEvent(handled);
    expect(navigate).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "™", code: "Digit2", altKey: true });
    expect(navigate).toHaveBeenLastCalledWith({
      to: "/project/$projectId/thread/$threadId",
      params: { projectId: "p1", threadId: "t-next" },
    });
  });
});
