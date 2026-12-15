// @vitest-environment jsdom

import { getAgentModelOptions, parseModelCatalog } from "@autopr/backend/convex/lib/agentModels";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { NewRepositoryComposer } from "./new-repository-composer";
import { RepositoryDraftContext, type RepositoryDraftControls } from "./repository-draft";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  createThread: vi.fn(),
  connected: true,
  branches: undefined as { name: string; sha: string; protected: boolean }[] | undefined,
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
    modelOptions: mocks.connected ? getAgentModelOptions(parseModelCatalog({
      codex: { default: "gpt-6.2-sol", models: [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol", credentialIds: ["openai-api-key"], reasoningEffort: { supported: ["low", "high"], default: "low" } }] },
    })) : [],
  }),
}));
vi.mock("#/lib/favorite-models", () => ({
  useFavoriteModels: () => ({ favoriteKeys: [], toggleFavorite: vi.fn() }),
}));
vi.mock("#/lib/github-branches", () => ({
  useGithubBranches: () => ({ data: mocks.branches && { branches: mocks.branches }, isPending: !mocks.branches }),
  useGithubInstallation: () => ({ data: { installed: true }, isPending: false }),
}));
vi.mock("#/components/new-thread/project-picker", () => ({ ProjectPicker: () => null }));
vi.mock("#/components/new-thread/environment-picker", () => ({ EnvironmentPicker: () => null }));
vi.mock("#/components/branch-picker", () => ({
  BranchPicker: ({ selectedBranch }: { selectedBranch: string }) => <p data-testid="branch">{selectedBranch}</p>,
}));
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

const branch = (name: string) => ({ name, sha: "abc", protected: false });

beforeEach(() => {
  mocks.branches = [branch("main")];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.navigate.mockClear();
  mocks.createThread.mockReset();
  mocks.connected = true;
  closeDraft.mockClear();
});

describe("NewRepositoryComposer", () => {
  it("can start on the default branch before the branches load", () => {
    mocks.branches = undefined;
    renderComposer();

    expect(screen.getByTestId("branch").textContent).toBe("main");
    typePrompt("Fix the login bug");
    expect((screen.getByRole("button", { name: "Start thread" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("falls back to an existing branch when the loaded list lacks the default one", () => {
    mocks.branches = [branch("a-fix")];
    renderComposer();

    expect(screen.getByTestId("branch").textContent).toBe("a-fix");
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
