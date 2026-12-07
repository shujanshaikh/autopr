// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({ status: undefined as unknown, userId: "user-1" }));

vi.mock("@workos/authkit-tanstack-react-start/client", () => ({
  useAuth: () => ({ user: { id: server.userId } }),
}));
vi.mock("#/lib/fetch-json", () => ({ fetchJson: () => server.status }));

const { useModelProviders } = await import("./model-providers");

const catalog = {
  anthropic: { defaultModel: "sonnet", models: [{ id: "sonnet", apiId: "claude-sonnet-5", label: "Sonnet", reasoningEfforts: ["high"] }] },
  openai: { defaultModel: "gpt-5.6-terra", models: [{ id: "gpt-5.6-terra", apiId: "gpt-5.6-terra", label: "GPT-5.6 Terra", reasoningEfforts: [] }] },
};

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  server.userId = "user-1";
});

describe("useModelProviders", () => {
  it("uses the user's last known status while the status loads", async () => {
    server.status = Promise.resolve({ keys: { openai: { hint: "9999" } }, catalog });
    const first = renderHook(() => useModelProviders(true), { wrapper });
    await waitFor(() => expect(first.result.current.modelsLoaded).toBe(true));
    first.unmount();

    server.status = new Promise(() => {});
    const reload = renderHook(() => useModelProviders(true), { wrapper });
    expect(reload.result.current.connected).toBe(true);
    expect(reload.result.current.modelOptions.map((option) => option.key)).toEqual(["openai:gpt-5.6-terra"]);
    expect(reload.result.current.modelsLoaded).toBe(false);
    reload.unmount();

    server.userId = "user-2";
    const otherUser = renderHook(() => useModelProviders(true), { wrapper });
    expect(otherUser.result.current.connected).toBe(false);
  });

  it("ignores a status saved before the catalog listed models by provider", () => {
    window.localStorage.setItem("autopr:harness-status:user-1", JSON.stringify({
      keys: { openai: { hint: "9999" } },
      catalog: { "claude-code": { models: [] }, codex: { models: [] } },
    }));
    server.status = new Promise(() => {});
    const loading = renderHook(() => useModelProviders(true), { wrapper });
    expect(loading.result.current).toMatchObject({ connected: false, modelOptions: [] });
  });
});
