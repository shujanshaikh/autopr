// @vitest-environment jsdom

import { getAgentModelOptions, parseModelCatalog } from "@autopr/backend/convex/lib/agentModels";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { NewRepositoryComposer } from "./new-repository-composer";
import { RepositoryDraftContext, type RepositoryDraftControls } from "./repository-draft";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  createThread: vi.fn(),
  connected: true,
  branchesLoaded: true,
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("#/lib/signed-in", () => ({ useSignedIn: () => true }));
vi.mock("convex/react", () => ({
  useQuery: () => [],
  useMutation: () => mocks.createThread,
}));
vi.mock("#/lib/model-providers", () => ({
  useModelProviders: () => ({
    connected: mocks.connected,
    issue: mocks.connected ? undefined : "missing-key",
    modelOptions: mocks.connected ? getAgentModelOptions(parseModelCatalog({
      codex: { default: "gpt-6.2-sol", models: [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol", credentialIds: ["openai-api-key"], reasoningEffort: { supported: ["low", "high"], default: "low" } }] },
    })) : [],
  }),
}));
vi.mock("#/lib/favorite-models", () => ({
  useFavoriteModels: () => ({ favoriteKeys: [], toggleFavorite: vi.fn() }),
}));
vi.mock("#/lib/github-branches", () => ({
  useGithubBranches: () => ({
    data: mocks.branchesLoaded ? { branches: [{ name: "main", sha: "abc", protected: false }] } : undefined,
    isPending: !mocks.branchesLoaded,
  }),
  useGithubInstallation: () => ({ data: { installed: true }, isPending: false }),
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
  mocks.branchesLoaded = true;
  closeDraft.mockClear();
});

describe("NewRepositoryComposer", () => {
  it("can start on the default branch before the branches load", () => {
    mocks.branchesLoaded = false;
    renderComposer();

    typePrompt("Fix the login bug");
    expect((screen.getByRole("button", { name: "Start thread" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("starts on a new branch unless the prompt box is switched to keep working on the chosen branch", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ projectId: "project-1" })));
    mocks.createThread.mockResolvedValue("thread-1");
    renderComposer();

    const toggle = screen.getByRole("button", { name: "New branch" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "On main" }).getAttribute("aria-pressed")).toBe("true");

    typePrompt("Fix the login bug");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start thread" })));

    expect(mocks.createThread).toHaveBeenCalledWith(expect.objectContaining({ baseBranch: "main", continueOnBranch: true }));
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
});
