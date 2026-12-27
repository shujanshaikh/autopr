// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { type FunctionReference, getFunctionName } from "convex/server";
import type { PropsWithChildren, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { THREAD_TABS_STORAGE_KEY } from "#/lib/thread-tabs";

const mocks = vi.hoisted(() => ({
  confirmed: true,
  sidebarThreads: [] as Array<{ threadId: string; projectId: string; title: string; updatedAt: number }>,
  turns: new Map<string, unknown[]>(),
  earlierByThread: new Map<string, unknown[]>(),
  watchers: new Map<string, () => void>(),
  query: vi.fn(),
  hydrate: vi.fn(async (args: { pieces: Array<{ messageId: string; piece: string }> }) =>
    args.pieces.map((piece) => ({ ...piece, parts: [{ type: "text", text: "hydrated" }] }))),
}));

const convex = vi.hoisted(() => ({
  watchQuery: (query: FunctionReference<"query">, { threadId }: { threadId: string }) => ({
    localQueryResult: () => mocks.turns.get(threadId),
    onUpdate: (listener: () => void) => {
      const key = `${getFunctionName(query)} ${threadId}`;
      mocks.watchers.set(key, listener);
      return () => mocks.watchers.delete(key);
    },
  }),
  prewarmQuery: () => undefined,
  query: async (query: FunctionReference<"query">, args: { threadId: string }) => {
    const name = getFunctionName(query);
    mocks.query(name, args);
    return name === "messages:listLatestTurn"
      ? mocks.turns.get(args.threadId) ?? []
      : { page: mocks.earlierByThread.get(args.threadId) ?? [] };
  },
  action: (_action: unknown, args: { pieces: Array<{ messageId: string; piece: string }> }) => mocks.hydrate(args),
}));

vi.mock("#/lib/signed-in", () => ({ useSignedIn: () => true }));
vi.mock("convex/react", () => ({
  useConvex: () => convex,
  useConvexAuth: () => ({ isAuthenticated: mocks.confirmed }),
  useQuery: (query: FunctionReference<"query">, args: unknown) => {
    if (args === "skip") return undefined;
    const name = getFunctionName(query);
    if (name === "projects:list") {
      return [{ projectId: "proj-1", repoOwner: "acme", repoName: "app", repoFullName: "acme/app" }];
    }
    if (name === "threads:listForTabs") return mocks.sidebarThreads;
    return undefined;
  },
  useAction: () => vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useRouterState: () => "/dashboard",
  useSearch: () => undefined,
  useMatchRoute: () => () => false,
}));

vi.mock("@autopr/ui/components/sidebar", () => ({
  SidebarProvider: ({ children }: PropsWithChildren) => <div>{children}</div>,
  SidebarInset: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));
vi.mock("@autopr/ui/components/tooltip", () => ({
  TooltipProvider: ({ children }: PropsWithChildren) => <div>{children}</div>,
  Tooltip: ({ children }: PropsWithChildren) => <div>{children}</div>,
  TooltipTrigger: ({ children, render: trigger }: { children?: ReactNode; render?: ReactNode }) => (
    <div>
      {trigger}
      {children}
    </div>
  ),
  TooltipContent: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));
vi.mock("#/components/workspace-sidebar", () => ({ WorkspaceSidebar: () => null }));
vi.mock("#/components/sidebar-resize-handle", () => ({
  SidebarResizeHandle: () => null,
  sidebarWidthValue: () => "260px",
  useSidebarWidth: () => [260, vi.fn()] as const,
}));
vi.mock("#/components/dashboard/delete-dialog", () => ({ DeleteDialog: () => null }));
vi.mock("#/components/new-thread/new-repository-composer", () => ({ NewRepositoryComposer: () => null }));
vi.mock("#/components/pilot/pilot-face", () => ({ PilotFace: () => null }));
vi.mock("#/lib/github-branches", () => ({ useGithubBranches: () => undefined }));
vi.mock("#/lib/github-repositories", () => ({ useGithubRepositories: () => undefined }));
vi.mock("#/lib/sidebar-threads", () => ({ useSidebarThreads: () => ({ threads: mocks.sidebarThreads, live: true }) }));

const { WorkspaceShell } = await import("./workspace-shell");

function seedSidebarThreads(prefix: string, count: number) {
  mocks.sidebarThreads = Array.from({ length: count }, (_, index) => {
    const threadId = `${prefix}-${index + 1}`;
    mocks.turns.set(threadId, [
      { messageId: `u-${threadId}`, role: "user", parts: [{ type: "text", text: "hi" }], updatedAt: 1 },
      { messageId: `a-${threadId}`, role: "assistant", parts: [], partsPieces: [`p-${threadId}`], updatedAt: 2 },
    ]);
    mocks.earlierByThread.set(threadId, [
      { messageId: `a-old-${threadId}`, role: "assistant", parts: [], partsPieces: [`old-${threadId}`], updatedAt: 1 },
    ]);
    return { threadId, projectId: "proj-1", title: `Thread ${index + 1}`, updatedAt: 1000 - index };
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  mocks.confirmed = true;
  window.localStorage.clear();
  mocks.sidebarThreads = [];
  mocks.turns.clear();
  mocks.earlierByThread.clear();
  mocks.watchers.clear();
  mocks.query.mockClear();
  mocks.hydrate.mockClear();
});

describe("WorkspaceShell thread warming", () => {
  it("does not warm 30 sidebar threads in the background on mount", async () => {
    seedSidebarThreads("sb", 30);
    vi.useFakeTimers();
    const view = render(<WorkspaceShell activeProjectId="proj-1" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });

    expect(mocks.watchers.size).toBe(0);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.hydrate).not.toHaveBeenCalled();
    view.unmount();
  });

  it("warms only the 5 most recent open tabs with latest turns only, leaving other sidebar threads cold", async () => {
    seedSidebarThreads("tab", 30);
    const storedTabs = Array.from({ length: 8 }, (_, index) => ({
      projectId: "proj-1",
      threadId: `tab-${index + 1}`,
    }));
    window.localStorage.setItem(THREAD_TABS_STORAGE_KEY, JSON.stringify(storedTabs));
    vi.useFakeTimers();

    const view = render(<WorkspaceShell activeProjectId="proj-1" activeThreadId="tab-2" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });

    expect([...mocks.watchers.keys()].sort()).toEqual([
      "messages:listLatestTurn tab-2",
      "messages:listLatestTurn tab-5",
      "messages:listLatestTurn tab-6",
      "messages:listLatestTurn tab-7",
      "messages:listLatestTurn tab-8",
      "threads:get tab-2",
      "threads:get tab-5",
      "threads:get tab-6",
      "threads:get tab-7",
      "threads:get tab-8",
    ]);
    expect(mocks.hydrate).toHaveBeenCalledTimes(5);
    expect(mocks.query.mock.calls.filter(([name]) => name === "messages:pageEarlierTurns")).toHaveLength(0);
    view.unmount();
  });

  it("leaves open tabs cold until Convex has accepted the sign-in", async () => {
    seedSidebarThreads("tab", 3);
    window.localStorage.setItem(THREAD_TABS_STORAGE_KEY, JSON.stringify([{ projectId: "proj-1", threadId: "tab-1" }]));
    vi.useFakeTimers();
    mocks.confirmed = false;

    const view = render(<WorkspaceShell activeProjectId="proj-1" />);
    await act(() => vi.advanceTimersByTimeAsync(2_500));
    expect(mocks.watchers.size).toBe(0);
    expect(mocks.query).not.toHaveBeenCalled();

    mocks.confirmed = true;
    view.rerender(<WorkspaceShell activeProjectId="proj-1" />);
    await act(() => vi.advanceTimersByTimeAsync(2_500));
    expect([...mocks.watchers.keys()]).toContain("messages:listLatestTurn tab-1");
    view.unmount();
  });
});
