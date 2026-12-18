// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  removeProjectWithSandbox: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useSearch: () => undefined,
  useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) =>
    select({ location: { pathname: "/project/project-1/thread/thread-1" } }),
}));

vi.mock("convex/react", () => ({
  useConvexAuth: () => ({ isAuthenticated: true }),
  useQuery: () => [
    {
      projectId: "project-1",
      repoOwner: "acme",
      repoName: "widget",
      repoFullName: "acme/widget",
      lastOpenedAt: 100,
      createdAt: 50,
    },
  ],
  useAction: () => mocks.removeProjectWithSandbox,
}));

vi.mock("@autopr/ui/components/sidebar", () => ({
  SidebarInset: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SidebarProvider: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@autopr/ui/components/tooltip", () => ({
  TooltipProvider: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("#/components/dashboard/delete-dialog", () => ({ DeleteDialog: () => null }));
vi.mock("#/components/new-thread/new-repository-composer", () => ({ NewRepositoryComposer: () => null }));
vi.mock("#/components/sidebar-resize-handle", () => ({
  SidebarResizeHandle: () => null,
  sidebarWidthValue: () => "16rem",
  useSidebarWidth: () => [256, vi.fn()] as const,
}));
vi.mock("#/components/thread-tabs", () => ({ ThreadTabs: () => null }));
vi.mock("#/components/workspace-sidebar", () => ({ WorkspaceSidebar: () => null }));
vi.mock("#/lib/sidebar-threads", () => ({ useLiveSidebarThreads: () => [] }));
vi.mock("#/lib/thread-messages-query", () => ({ useKeepThreadsWarm: () => undefined }));

import { WorkspaceShell } from "./workspace-shell";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.navigate.mockClear();
  mocks.removeProjectWithSandbox.mockClear();
});

describe("WorkspaceShell", () => {
  it("does not eagerly fetch GitHub repositories, branches, or account status on mount", async () => {
    const fetchMock = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetchMock);

    render(
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceShell activeProjectId="project-1" activeThreadId="thread-1">
          <p>Thread view</p>
        </WorkspaceShell>
      </QueryClientProvider>,
    );

    expect(screen.getByText("Thread view")).toBeTruthy();
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
