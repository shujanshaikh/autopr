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
  anthropic: { defaultModel: "claude-sonnet-5", models: [{ id: "claude-sonnet-5", label: "Sonnet", reasoningEfforts: ["high"] }] },
  openai: { defaultModel: "gpt-5.6-terra", models: [{ id: "gpt-5.6-terra", label: "GPT-5.6 Terra", reasoningEfforts: [] }] },
};

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

const sharedWrapper = () => {
  const client = new QueryClient();
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
};

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  server.userId = "user-1";
});

describe("useModelProviders", () => {
  it("keeps a limited plan paused even when a key is saved, until the user chooses the key", async () => {
    const keys = { openai: { hint: "1234" } };
    server.status = Promise.resolve({ keys, chatgpt: "limited", catalog });
    const paused = renderHook(() => useModelProviders(true), { wrapper });
    await waitFor(() => expect(paused.result.current.issue).toBe("plan-limit"));
    expect(paused.result.current.modelOptions).toEqual([]);
    paused.unmount();
    server.status = Promise.resolve({ keys, chatgpt: "standby", catalog });
    const switched = renderHook(() => useModelProviders(true), { wrapper });
    await waitFor(() => expect(switched.result.current.connected).toBe(true));
    expect(switched.result.current.modelOptions.map((model) => model.provider)).toEqual(["openai"]);
  });

  it("asks again for a status that failed once a chat goes from its saved copy to live data", async () => {
    server.status = Promise.reject(new TypeError("Failed to fetch"));
    const { result, rerender } = renderHook(({ live }) => {
      useModelProviders(live);
      return useModelProviders(true);
    }, { initialProps: { live: false }, wrapper: sharedWrapper() });
    await waitFor(() => expect(result.current.issue).toBe("unavailable"));
    server.status = Promise.resolve({ keys: { openai: { hint: "9999" } }, catalog });
    rerender({ live: true });
    await waitFor(() => expect(result.current.connected).toBe(true));
  });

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
});
