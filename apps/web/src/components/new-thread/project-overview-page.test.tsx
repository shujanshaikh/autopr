// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { getFunctionName } from "convex/server";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  createThread: vi.fn(async () => "thread-1"),
  project: undefined as Record<string, unknown> | undefined,
  loadedProject: null as Record<string, unknown> | undefined | null,
  search: {} as { prompt?: string },
}));

const project = {
  projectId: "p1",
  repoFullName: "acme/web",
  repoOwner: "acme",
  repoName: "web",
  defaultBranch: "main",
  currentBranch: "main",
};

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: object) => ({ ...options, useParams: () => ({ projectId: "p1" }), useSearch: () => mocks.search }),
  useNavigate: () => mocks.navigate,
  useRouter: () => ({ preloadRoute: vi.fn(async () => undefined) }),
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));

vi.mock("convex/react", () => ({
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQuery: (ref: Parameters<typeof getFunctionName>[0], args: unknown) => {
    if (args === "skip") return undefined;
    const name = getFunctionName(ref);
    if (name === "projects:get") return mocks.loadedProject === null ? mocks.project ?? project : mocks.loadedProject;
    if (name === "projects:list") return [mocks.project ?? project];
    if (name === "threads:listByProject") return [];
    if (name === "userSettings:get") return {};
    return undefined;
  },
  useMutation: () => mocks.createThread,
}));

vi.mock("#/lib/user-preferences", async () => {
  const { DEFAULT_USER_PREFERENCES } = await import("@autopr/backend/convex/lib/userPreferences");
  return { useUserPreferences: () => ({ preferences: DEFAULT_USER_PREFERENCES, loaded: true, update: vi.fn() }) };
});

vi.mock("#/lib/model-providers", () => ({
  useModelProviders: () => ({
    modelOptions: [{ key: "openai-codex:gpt-5.6-sol", provider: "openai-codex", modelId: "gpt-5.6-sol", label: "GPT-5.6-Sol" }],
    modelsLoaded: true,
    connected: true,
    issue: undefined,
  }),
}));

vi.mock("#/lib/github-branches", () => ({
  useGithubBranches: () => ({
    data: { branches: [{ name: "main", sha: "abc1234", protected: false }] },
    isPending: false,
    isError: false,
    error: null,
  }),
}));

vi.mock("#/components/thread/prompt-image-uploads", () => ({
  usePromptImageUploadManager: () => ({
    uploadImageFile: async () => ({ type: "file", url: "https://files.test/shot.png", mediaType: "image/png", filename: "shot.png" }),
  }),
}));
vi.mock("#/components/workspace-shell", () => ({ useDeleteProject: () => vi.fn() }));
vi.mock("#/lib/favorite-models", () => ({ useFavoriteModels: () => ({ favoriteKeys: [], toggleFavorite: vi.fn() }) }));
vi.mock("#/components/project-agent-settings", () => ({ ProjectAgentSettings: () => null }));
vi.mock("#/components/thread/sandbox-environment-view", () => ({ SandboxEnvironmentDialog: () => null }));
vi.mock("#/components/github/open-pull-request-dialog", () => ({ OpenGithubPullRequestDialog: () => null }));

const { Route } = await import("#/routes/project/$projectId/index");
const { SETUP_PROMPT } = await import("#/components/new-thread/setup-action");
const ProjectOverviewRoute = (Route as unknown as { component: () => ReactNode }).component;

function renderPage() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ProjectOverviewRoute />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  mocks.project = undefined;
  mocks.loadedProject = null;
  mocks.search = {};
  vi.unstubAllGlobals();
  mocks.navigate.mockClear();
  mocks.createThread.mockClear();
});

describe("ProjectOverviewPage", () => {
  it("starts a setup thread from the Set up action", async () => {
    renderPage();

    const setUp = await screen.findByRole("button", { name: "Set up" });
    await waitFor(() => expect(setUp.hasAttribute("disabled")).toBe(false));
    fireEvent.click(setUp);

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    expect(mocks.createThread).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1", baseBranch: "main" }));
    expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({
      to: "/project/$projectId/thread/$threadId",
      params: { projectId: "p1", threadId: "thread-1" },
      search: expect.objectContaining({ prompt: SETUP_PROMPT }),
    }));
    expect(SETUP_PROMPT).toContain(".autopr/setup.sh");
  });

  it("starts Set up without the draft's photos", async () => {
    URL.createObjectURL = () => "blob:shot";
    URL.revokeObjectURL = () => undefined;
    renderPage();

    const setUp = await screen.findByRole("button", { name: "Set up" });
    await waitFor(() => expect(setUp.hasAttribute("disabled")).toBe(false));
    fireEvent.change(screen.getByLabelText("Attach prompt images"), {
      target: { files: [new File(["x"], "shot.png", { type: "image/png" })] },
    });
    await screen.findByRole("img", { name: "shot.png" });
    fireEvent.click(setUp);

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    expect(window.sessionStorage.getItem("thread-prompt-handoff:thread-1")).toBeNull();
  });

  it("prefills the prompt handed over from the command menu and clears it from the URL", async () => {
    mocks.search = { prompt: "Fix the flaky login test" };
    renderPage();

    const prompt = await screen.findByRole("textbox", { name: "Thread prompt" });
    expect((prompt as HTMLTextAreaElement).value).toBe("Fix the flaky login test");
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/project/$projectId", params: { projectId: "p1" }, search: {}, replace: true });
  });

  it("sends a prompt straight away, starting the thread on its own machine from the chosen branch", async () => {
    renderPage();

    const prompt = await screen.findByRole("textbox", { name: "Thread prompt" });
    fireEvent.change(prompt, { target: { value: "Add tests" } });
    fireEvent.keyDown(prompt, { key: "Enter" });

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    expect(mocks.createThread).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1", baseBranch: "main" }));
    expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({
      params: { projectId: "p1", threadId: "thread-1" },
      search: expect.objectContaining({ prompt: "Add tests" }),
    }));
  });

  it("renders a switched-to project from the project list before its own query loads", () => {
    mocks.loadedProject = undefined;
    renderPage();

    expect(screen.queryByText("Loading project…")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Thread prompt" })).toBeTruthy();
  });
});
