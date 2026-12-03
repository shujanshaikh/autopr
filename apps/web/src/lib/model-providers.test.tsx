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
  "claude-code": { defaultModel: "sonnet", models: [{ id: "sonnet", label: "Sonnet", reasoningEfforts: ["high"] }] },
  codex: { defaultModel: "gpt-5.6-terra", models: [{ id: "gpt-5.6-terra", label: "GPT-5.6 Terra", reasoningEfforts: [] }] },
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
  it("offers only the models of harnesses the user has a key for", async () => {
    server.status = Promise.resolve({ keys: { anthropic: { hint: "1234" } }, catalog });
    const { result } = renderHook(() => useModelProviders(true), { wrapper });
    await waitFor(() => expect(result.current.modelsLoaded).toBe(true));
    expect(result.current.modelOptions.map((option) => option.key)).toEqual(["claude-code:sonnet"]);
    expect(result.current).toMatchObject({ connected: true, issue: undefined });
  });

  it("asks for a key when the user has none, and reports a status it could not load", async () => {
    server.status = Promise.resolve({ keys: {}, catalog });
    const missing = renderHook(() => useModelProviders(true), { wrapper });
    await waitFor(() => expect(missing.result.current.issue).toBe("missing-key"));
    expect(missing.result.current.connected).toBe(false);
    missing.unmount();

    server.status = Promise.reject(new Error("down"));
    const failing = renderHook(() => useModelProviders(true), { wrapper });
    await waitFor(() => expect(failing.result.current.issue).toBe("unavailable"));
  });

  it("uses the user's last known status while the status loads", async () => {
    server.status = Promise.resolve({ keys: { openai: { hint: "9999" } }, catalog });
    const first = renderHook(() => useModelProviders(true), { wrapper });
    await waitFor(() => expect(first.result.current.modelsLoaded).toBe(true));
    first.unmount();

    server.status = new Promise(() => {});
    const reload = renderHook(() => useModelProviders(true), { wrapper });
    expect(reload.result.current.connected).toBe(true);
    expect(reload.result.current.modelOptions.map((option) => option.key)).toEqual(["codex:gpt-5.6-terra"]);
    expect(reload.result.current.modelsLoaded).toBe(false);
    reload.unmount();

    server.userId = "user-2";
    const otherUser = renderHook(() => useModelProviders(true), { wrapper });
    expect(otherUser.result.current.connected).toBe(false);
  });
});
