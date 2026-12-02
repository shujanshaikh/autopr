// @vitest-environment jsdom

import { getAgentModelOptions, parseHarnessCatalog } from "@autopr/backend/convex/lib/agentModels";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { NewRepositoryComposer } from "./new-repository-composer";
import { RepositoryDraftContext, type RepositoryDraftControls } from "./repository-draft";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  createThread: vi.fn(),
  connected: true,
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("convex/react", () => ({
  useConvexAuth: () => ({ isAuthenticated: true }),
  useQuery: () => [],
  useMutation: () => mocks.createThread,
}));
vi.mock("#/lib/model-providers", () => ({
  useModelProviders: () => ({
    connected: mocks.connected,
    issue: mocks.connected ? undefined : "missing-key",
    modelOptions: mocks.connected ? getAgentModelOptions(parseHarnessCatalog({
      codex: { default: "gpt-6.2-sol", models: [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol", credentialIds: ["openai-api-key"], reasoningEffort: { supported: ["low", "high"], default: "low" } }] },
    })) : [],
  }),
}));
vi.mock("#/lib/favorite-models", () => ({
  useFavoriteModels: () => ({ favoriteKeys: [], toggleFavorite: vi.fn() }),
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
vi.mock("#/components/thread/thread-start-preview", () => ({
  ThreadStartPreview: ({ prompt }: { prompt: string }) => <p>Starting: {prompt}</p>,
}));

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
  addRepository: vi.fn(),
  closeDraft,
} as unknown as RepositoryDraftControls;

function renderComposer() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RepositoryDraftContext value={draft}>
        <NewRepositoryComposer />
      </RepositoryDraftContext>
    </QueryClientProvider>,
  );
}

function typePrompt(text: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "Thread prompt" }), { target: { value: text } });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.navigate.mockClear();
  mocks.createThread.mockReset();
  mocks.connected = true;
  closeDraft.mockClear();
});

describe("NewRepositoryComposer", () => {
  it("shows the model picker for a new repository", () => {
    renderComposer();
    expect(screen.getByRole("button", { name: /Choose model, currently/ })).toBeTruthy();
  });

  it("adds the repository, starts a thread on the chosen branch, and opens it with the prompt", async () => {
    const fetchMock = vi.fn(async () => Response.json({ projectId: "p-new" }));
    vi.stubGlobal("fetch", fetchMock);
    mocks.createThread.mockResolvedValue("t-new");
    renderComposer();

    typePrompt("Fix the login bug");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start thread" })));

    expect(fetchMock).toHaveBeenCalledWith("/api/projects/from-github", expect.objectContaining({ method: "POST" }));
    expect(mocks.createThread).toHaveBeenCalledWith({
      projectId: "p-new",
      title: "New thread",
      baseBranch: "main",
      agentProvider: "codex",
      agentModel: "gpt-6.2-sol",
      agentReasoningEffort: "low",
    });
    expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({
      to: "/project/$projectId/thread/$threadId",
      params: { projectId: "p-new", threadId: "t-new" },
      search: { prompt: "Fix the login bug", provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "low" },
    }));
    expect(closeDraft).toHaveBeenCalledOnce();
  });

  it("keeps the prompt and shows the error when the repository cannot be added", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Install the GitHub App first." }, { status: 403 })));
    renderComposer();

    typePrompt("Fix the login bug");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start thread" })));

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(mocks.createThread).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox", { name: "Thread prompt" }) as HTMLTextAreaElement).value).toBe("Fix the login bug");
  });

  it("waits for a prompt and a connected model before it can send", () => {
    mocks.connected = false;
    renderComposer();
    const send = screen.getByRole("button", { name: "Start thread" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);

    typePrompt("Fix the login bug");
    expect(send.disabled).toBe(true);
  });
});
