// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { getFunctionName } from "convex/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { NewRepositoryComposer } from "./new-repository-composer";
import { RepositoryDraftContext, type RepositoryDraftControls } from "./repository-draft";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  projects: [] as Array<{ projectId: string; repoFullName: string; sandboxStatus: string }> | undefined,
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("convex/react", () => ({
  useConvexAuth: () => ({ isAuthenticated: true }),
  useQuery: (ref: Parameters<typeof getFunctionName>[0]) =>
    getFunctionName(ref) === "projects:list" ? mocks.projects : undefined,
}));
vi.mock("#/lib/github-branches", () => ({
  useGithubBranches: () => ({
    data: { branches: [{ name: "main", sha: "abc", protected: false }], githubApp: { installed: true } },
    isPending: false,
  }),
}));
vi.mock("#/components/new-thread/project-picker", () => ({ ProjectPicker: () => null }));
vi.mock("#/components/new-thread/environment-picker", () => ({ EnvironmentPicker: () => null }));
vi.mock("#/components/branch-picker", () => ({ BranchPicker: () => null }));

const repository = {
  id: 7,
  fullName: "acme/web",
  owner: "acme",
  name: "web",
  htmlUrl: "https://github.com/acme/web",
  cloneUrl: "https://github.com/acme/web.git",
  defaultBranch: "main",
};

const closeDraft = vi.fn();
const draft = {
  repository,
  provider: "daytona",
  addRepository: vi.fn(),
  closeDraft,
  setProvider: vi.fn(),
} as unknown as RepositoryDraftControls;

function renderComposer() {
  const client = new QueryClient();
  const view = () => (
    <QueryClientProvider client={client}>
      <RepositoryDraftContext value={draft}>
        <NewRepositoryComposer />
      </RepositoryDraftContext>
    </QueryClientProvider>
  );
  const { rerender } = render(view());
  return () => rerender(view());
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.navigate.mockClear();
  closeDraft.mockClear();
  mocks.projects = [];
  draft.repository = repository as never;
});

describe("NewRepositoryComposer", () => {
  it("opens the new project as soon as it exists instead of waiting for the sandbox", async () => {
    let finish: (response: Response) => void = () => undefined;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    const rerender = renderComposer();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create sandbox" })));
    expect(mocks.navigate).not.toHaveBeenCalled();

    draft.repository = { ...repository, fullName: "acme/other", name: "other" } as never;
    mocks.projects = [{ projectId: "p-other", repoFullName: "acme/other", sandboxStatus: "creating" }];
    rerender();
    expect(mocks.navigate).not.toHaveBeenCalled();

    mocks.projects = [{ projectId: "p-new", repoFullName: "acme/web", sandboxStatus: "creating" }];
    rerender();
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/project/$projectId", params: { projectId: "p-new" } });
    expect(closeDraft).toHaveBeenCalledOnce();

    await act(async () => finish(Response.json({ projectId: "p-new" })));
    expect(mocks.navigate).toHaveBeenCalledOnce();
  });

  it("leaves an existing project for the response to resolve", async () => {
    let finish: (response: Response) => void = () => undefined;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    mocks.projects = [{ projectId: "p-old", repoFullName: "acme/web", sandboxStatus: "creating" }];
    renderComposer();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create sandbox" })));
    expect(mocks.navigate).not.toHaveBeenCalled();

    await act(async () => finish(Response.json({ error: "This repository already uses E2B." }, { status: 409 })));
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(closeDraft).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toBeTruthy();
  });

  it("waits for the response when the project list had not loaded at submit", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    mocks.projects = undefined;
    const rerender = renderComposer();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create sandbox" })));
    mocks.projects = [{ projectId: "p-old", repoFullName: "acme/web", sandboxStatus: "creating" }];
    rerender();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });
});
