// @vitest-environment jsdom

import { getAgentModelOptions, parseModelCatalog } from "@autopr/backend/convex/lib/agentModels";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ConvexError } from "convex/values";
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
    data: { branches: [{ name: "main", sha: "abc", protected: false }], githubApp: { installed: true } },
    isPending: false,
  }),
}));
vi.mock("#/components/new-thread/project-picker", () => ({ ProjectPicker: () => null }));
vi.mock("#/components/devices/machine-picker", () => ({ MachinePicker: () => null }));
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
  closeDraft.mockClear();
});

describe("NewRepositoryComposer", () => {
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

  it("shows what the backend said when the chosen device is gone", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ projectId: "project-1" })));
    const error = new ConvexError<string | Record<string, string>>("[CONVEX M(threads:create)] [Request ID: 1] Server Error");
    error.data = { code: "DEVICE_NOT_FOUND", message: "This device is not paired with your account." };
    mocks.createThread.mockRejectedValue(error);
    renderComposer();

    typePrompt("Fix the login bug");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start thread" })));

    expect((await screen.findByRole("alert")).textContent).toBe("This device is not paired with your account.");
  });
});
