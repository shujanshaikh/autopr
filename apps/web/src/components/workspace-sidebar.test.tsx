// @vitest-environment jsdom

import { SidebarProvider } from "@autopr/ui/components/sidebar";
import { TooltipProvider } from "@autopr/ui/components/tooltip";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const navigate = vi.fn();
const convex = {
  prewarmQuery: vi.fn(),
  query: vi.fn(async () => []),
  action: vi.fn(async () => []),
};

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
  useRouter: () => ({ invalidate: vi.fn() }),
  useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) => select({ location: { pathname: "/" } }),
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));
vi.mock("convex/react", () => ({ useMutation: () => vi.fn(async () => null), useConvex: () => convex }));
vi.mock("#/components/auth/workos-user-button", () => ({ WorkOSUserButton: () => null }));
vi.mock("#/components/mode-toggle", () => ({ ModeToggle: () => null }));

const { WorkspaceSidebar } = await import("./workspace-sidebar");
type SidebarProps = Parameters<typeof WorkspaceSidebar>[0];

const now = Date.now();
const projects = [
  { projectId: "p1", repoFullName: "acme/web", sandboxProvider: "daytona", createdAt: 1, updatedAt: 1 },
] as unknown as NonNullable<SidebarProps["projects"]>;
const threads = [
  { threadId: "t-active", projectId: "p1", title: "Ship the composer", createdAt: now - 1_000, updatedAt: now - 1_000 },
  { threadId: "t-settled", projectId: "p1", title: "Old cleanup", createdAt: now - 10_000, updatedAt: now - 10_000, settledOverride: "settled", settledAt: now - 5_000 },
] as unknown as NonNullable<SidebarProps["threads"]>;

function renderSidebar() {
  render(
    <TooltipProvider>
      <SidebarProvider>
        <WorkspaceSidebar
          projects={projects}
          threads={threads}
          onCreateProject={vi.fn()}
          onOpenSettings={vi.fn()}
        />
      </SidebarProvider>
    </TooltipProvider>,
  );
}

beforeEach(() => {
  window.matchMedia = (query: string) =>
    ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

afterEach(() => {
  cleanup();
  navigate.mockClear();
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
});
