// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  mutate: vi.fn(async (_name: string, _args: unknown) => null),
  drawnRows: [] as string[],
}));

vi.mock("convex/react", async () => {
  const { getFunctionName } = await import("convex/server");
  const settled = { results: [], status: "Exhausted", loadMore: () => undefined };
  const convex = {};
  return {
    useConvex: () => convex,
    useQuery: () => undefined,
    usePaginatedQuery: () => settled,
    useMutation: (mutation: Parameters<typeof getFunctionName>[0]) => {
      const name = getFunctionName(mutation);
      return (args: unknown) => mocks.mutate(name, args);
    },
  };
});
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: ReactNode }) => <a href="#link">{children}</a>,
  useNavigate: () => mocks.navigate,
  useRouter: () => ({ preloadRoute: async () => undefined }),
  useRouterState: () => false,
}));
vi.mock("@autopr/ui/components/hover-card", () => ({
  createHoverCardHandle: () => ({ close: () => undefined }),
  HoverCardTrigger: ({ payload, children }: { payload: string; children?: ReactNode }) => {
    mocks.drawnRows.push(payload);
    return <li data-testid={payload}>{children}</li>;
  },
}));
vi.mock("#/lib/signed-in", () => ({ useSignedIn: () => true }));
vi.mock("#/lib/user-preferences", () => ({ useUserPreferences: () => ({ preferences: {}, loaded: false }) }));
vi.mock("#/lib/thread-messages-query", () => ({ prefetchThread: async () => undefined }));
vi.mock("#/components/auth/workos-user-button", () => ({ WorkOSUserButton: () => null }));
vi.mock("#/components/thread-hover-card", () => ({ ThreadHoverCard: () => null }));
vi.mock("#/components/command-palette", () => ({ CommandPalette: () => null }));
vi.mock("#/components/pilot/pilot-dialog", () => ({ PilotDialog: () => null }));
vi.mock("#/components/pilot/pilot-face", () => ({ PilotFace: () => null }));

import { SidebarProvider } from "@autopr/ui/components/sidebar";
import { WorkspaceSidebar, type WorkspaceProject, type WorkspaceThread } from "./workspace-sidebar";

const NOW = Date.UTC(2026, 11, 20, 12);
const MINUTE = 60_000;
const projects = [{ projectId: "p1", repoFullName: "acme/widget", updatedAt: NOW }] as WorkspaceProject[];

function thread(index: number, extra: Partial<WorkspaceThread> = {}) {
  return {
    threadId: `thread-${index}`,
    projectId: "p1",
    title: `Thread ${index}`,
    createdAt: NOW - index * MINUTE,
    updatedAt: NOW - index * MINUTE,
    activity: "idle",
    ...extra,
  } as WorkspaceThread;
}

function pushed(changes: Record<number, Partial<WorkspaceThread>> = {}) {
  return Array.from({ length: 20 }, (_, index) => thread(index + 1, changes[index + 1]))
    .sort((left, right) => right.updatedAt - left.updatedAt);
}

function sidebar(threads: WorkspaceThread[], activeThreadId = "thread-1", saved = false) {
  return (
    <SidebarProvider>
      <WorkspaceSidebar
        projects={projects}
        threads={threads}
        saved={saved}
        activeProjectId="p1"
        activeThreadId={activeThreadId}
        onCreateProject={() => undefined}
        onOpenSettings={() => undefined}
      />
    </SidebarProvider>
  );
}

function drawn() {
  return [...new Set(mocks.drawnRows.splice(0))].sort();
}

async function choose(title: string, ...items: string[]) {
  fireEvent.click(screen.getByLabelText(`Actions for ${title}`));
  await act(() => vi.advanceTimersByTimeAsync(100));
  for (const item of items) {
    const menuItem = screen.getByText(item, { selector: "[role=menuitem], [role=menuitem] *" });
    fireEvent.mouseMove(menuItem);
    await act(() => vi.advanceTimersByTimeAsync(100));
    fireEvent.click(menuItem);
    await act(() => vi.advanceTimersByTimeAsync(100));
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
  mocks.navigate.mockClear();
  mocks.mutate.mockClear();
  mocks.drawnRows.length = 0;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("WorkspaceSidebar", () => {
  it("redraws only the thread that changed, even when it moves", () => {
    const { rerender } = render(sidebar(pushed()));
    expect(drawn()).toHaveLength(20);

    rerender(sidebar(pushed({ 5: { updatedAt: NOW + 1, pinnedAt: NOW, activity: "working" } })));
    expect(drawn()).toEqual(["thread-5"]);
    expect(screen.getAllByTestId(/^thread-/).slice(0, 6).map((row) => row.dataset.testid))
      .toEqual(["thread-5", "thread-1", "thread-2", "thread-3", "thread-4", "thread-6"]);
    expect(screen.getByTestId("thread-5").textContent).toContain("Working");
  });

  it("redraws only the rows whose highlight or number hint changed", () => {
    const { rerender } = render(sidebar(pushed()));
    drawn();

    rerender(sidebar(pushed(), "thread-2"));
    expect(drawn()).toEqual(["thread-1", "thread-2"]);

    fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
    expect(drawn()).toHaveLength(9);
    expect(screen.getByTestId("thread-9").textContent).toContain("⌘9");
    fireEvent.keyUp(window, { key: "Control" });
    expect(screen.getByTestId("thread-9").textContent).not.toContain("⌘9");
  });

  it("keeps the time labels moving on rows that do not change", async () => {
    render(sidebar(pushed({ 3: { settledOverride: "settled" } })));
    fireEvent.click(screen.getByText(/^Settled/, { selector: "button, button *" }));
    expect(screen.getByTestId("thread-2").textContent).toContain("2m");
    expect(screen.getByTestId("thread-3").textContent).toContain("3m");
    drawn();

    await act(() => vi.advanceTimersByTimeAsync(5 * MINUTE));
    expect(screen.getByTestId("thread-2").textContent).toContain("7m");
    expect(screen.getByTestId("thread-3").textContent).toContain("8m");
    expect(drawn()).toEqual([]);
  });

  it("turns the row actions on once live data confirms rows that look the same", () => {
    const locked = () => screen.getByLabelText("Actions for Thread 1").closest("[inert]");
    const { rerender } = render(sidebar(pushed(), "thread-1", true));
    expect(locked()).not.toBeNull();

    rerender(sidebar(pushed()));
    expect(locked()).toBeNull();
  });

  it("settling the open thread opens the thread that another update put first", async () => {
    const { rerender } = render(sidebar(pushed()));
    rerender(sidebar(pushed({ 7: { pinnedAt: NOW } })));

    await choose("Thread 1", "Settle thread");

    expect(mocks.mutate).toHaveBeenCalledWith("threads:setSettlement", { threadId: "thread-1", settled: true });
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/project/$projectId/thread/$threadId",
      params: { projectId: "p1", threadId: "thread-7" },
    });
  });

  it("saves the typed name when another thread updates during a rename", async () => {
    const { rerender } = render(sidebar(pushed()));
    await choose("Thread 4", "Rename thread");
    fireEvent.change(screen.getByLabelText("Thread title"), { target: { value: "Better name" } });
    rerender(sidebar(pushed({ 9: { updatedAt: NOW + 1 } }), "thread-2"));
    fireEvent.keyDown(screen.getByLabelText("Thread title"), { key: "Enter" });

    expect(mocks.mutate).toHaveBeenCalledWith("threads:updateTitle", { threadId: "thread-4", title: "Better name" });
  });

  it("adds a thread to a Pilot that arrived after the row was drawn", async () => {
    const { rerender } = render(sidebar(pushed()));
    rerender(sidebar([...pushed(), thread(30, { title: "Atlas", pilot: { face: "" } } as Partial<WorkspaceThread>)]));

    await choose("Thread 4", "Add to Pilot", "Atlas");

    expect(mocks.mutate).toHaveBeenCalledWith("pilots:addToCrew", { pilotThreadId: "thread-30", threadId: "thread-4" });
  });
});
