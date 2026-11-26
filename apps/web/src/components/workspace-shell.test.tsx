// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { getFunctionName } from "convex/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const navigate = vi.fn();
const removeWithSandbox = vi.fn(async () => null);

const projects = [
  { projectId: "deleted", repoFullName: "me/deleted", sandboxStatus: "ready", createdAt: 1, updatedAt: 30, lastOpenedAt: 30 },
  { projectId: "older", repoFullName: "me/older", sandboxStatus: "ready", createdAt: 1, updatedAt: 10 },
  { projectId: "recent", repoFullName: "me/recent", sandboxStatus: "ready", createdAt: 1, updatedAt: 5, lastOpenedAt: 20 },
];

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
  useSearch: () => undefined,
}));

vi.mock("convex/react", () => ({
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQuery: (ref: Parameters<typeof getFunctionName>[0], args: unknown) =>
    args !== "skip" && getFunctionName(ref) === "projects:list" ? projects : undefined,
  useAction: () => removeWithSandbox,
  useMutation: () => vi.fn(),
}));

vi.mock("#/lib/codex-status", () => ({ useCodexStatus: () => ({ data: undefined, refetch: vi.fn() }) }));
vi.mock("#/lib/grok-status", () => ({ useGrokStatus: () => ({ data: undefined, refetch: vi.fn() }) }));

vi.mock("#/components/workspace-sidebar", () => ({
  WorkspaceSidebar: ({ onDeleteProject }: { onDeleteProject: (projectId: string) => void }) => (
    <button type="button" onClick={() => onDeleteProject("deleted")}>
      Delete active project
    </button>
  ),
}));

window.matchMedia = (query: string) =>
  ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;

const { WorkspaceShell } = await import("./workspace-shell");

afterEach(() => {
  cleanup();
  navigate.mockClear();
});

describe("WorkspaceShell", () => {
  it("opens the most recent remaining project after deleting the active one", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceShell activeProjectId="deleted" />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Delete active project" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete project" }));

    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    expect(removeWithSandbox).toHaveBeenCalledWith({ projectId: "deleted" });
    expect(navigate).toHaveBeenCalledWith({
      to: "/project/$projectId",
      params: { projectId: "recent" },
      replace: true,
    });
  });
});
