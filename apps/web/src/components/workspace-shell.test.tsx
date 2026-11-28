// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { getFunctionName } from "convex/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const navigate = vi.fn();
let pathname = "/project/deleted";
const removeWithSandbox = vi.fn(async () => null);

const projects = [
  { projectId: "deleted", repoFullName: "me/deleted", sandboxStatus: "ready", createdAt: 1, updatedAt: 30, lastOpenedAt: 30 },
  { projectId: "older", repoFullName: "me/older", sandboxStatus: "ready", createdAt: 1, updatedAt: 10 },
  { projectId: "recent", repoFullName: "me/recent", sandboxStatus: "ready", createdAt: 1, updatedAt: 5, lastOpenedAt: 20 },
];

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
  useSearch: () => undefined,
  useMatchRoute: () => () => false,
  useRouterState: () => pathname,
}));

vi.mock("convex/react", () => ({
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQuery: (ref: Parameters<typeof getFunctionName>[0], args: unknown) =>
    args !== "skip" && getFunctionName(ref) === "projects:list" ? projects : undefined,
  useAction: () => removeWithSandbox,
  useMutation: () => vi.fn(),
  useConvex: () => ({ prewarmQuery: vi.fn(), query: vi.fn(async () => []), action: vi.fn(async () => []) }),
}));

vi.mock("#/components/workspace-sidebar", () => ({ WorkspaceSidebar: () => null }));
vi.mock("#/components/new-thread/new-repository-composer", () => ({ NewRepositoryComposer: () => <p>Repository draft</p> }));

window.matchMedia = (query: string) =>
  ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;

const { useDeleteProject, WorkspaceShell } = await import("./workspace-shell");
const { useRepositoryDraft } = await import("#/components/new-thread/repository-draft");

function AddRepository() {
  const { addRepository } = useRepositoryDraft();
  return (
    <button type="button" onClick={() => addRepository()}>
      Add repository
    </button>
  );
}

function DeleteActiveProject() {
  const deleteProject = useDeleteProject();
  return (
    <button type="button" onClick={() => deleteProject("deleted")}>
      Delete active project
    </button>
  );
}

afterEach(() => {
  cleanup();
  navigate.mockClear();
  pathname = "/project/deleted";
});

describe("WorkspaceShell", () => {
  it("opens the most recent remaining project after deleting the active one", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceShell activeProjectId="deleted">
          <DeleteActiveProject />
        </WorkspaceShell>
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

  it("forgets the repository draft once you leave the page it was opened on", () => {
    const queryClient = new QueryClient();
    const shell = () => (
      <QueryClientProvider client={queryClient}>
        <WorkspaceShell activeProjectId="deleted">
          <AddRepository />
        </WorkspaceShell>
      </QueryClientProvider>
    );
    pathname = "/project/deleted/thread/t1";
    const { rerender } = render(shell());

    fireEvent.click(screen.getByRole("button", { name: "Add repository" }));
    expect(screen.getByText("Repository draft")).toBeTruthy();

    pathname = "/project/deleted/thread/t2";
    rerender(shell());
    pathname = "/project/deleted/thread/t1";
    rerender(shell());

    expect(screen.queryByText("Repository draft")).toBeNull();
    expect(screen.getByRole("button", { name: "Add repository" })).toBeTruthy();
  });
});
