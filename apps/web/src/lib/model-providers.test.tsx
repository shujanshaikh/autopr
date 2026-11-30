// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const statuses = vi.hoisted(() => ({ codex: undefined as unknown, grok: undefined as unknown }));

vi.mock("#/lib/fetch-json", () => ({
  fetchJson: (url: string) => url.includes("codex") ? statuses.codex : statuses.grok,
}));

const { useModelProviders } = await import("./model-providers");

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("useModelProviders", () => {
  it("uses the last known connection while the statuses load", async () => {
    statuses.codex = Promise.resolve({ connected: true, models: ["gpt-5.5"] });
    statuses.grok = Promise.resolve({ connected: false });
    const first = renderHook(() => useModelProviders(true), { wrapper });
    expect(first.result.current.connected).toBe(false);
    await waitFor(() => expect(first.result.current.connected).toBe(true));
    first.unmount();

    statuses.codex = new Promise(() => {});
    statuses.grok = new Promise(() => {});
    const reload = renderHook(() => useModelProviders(true), { wrapper });
    expect(reload.result.current.connected).toBe(true);
    expect(reload.result.current.modelOptions.length).toBeGreaterThan(0);
  });

  it("follows the server once it answers", async () => {
    window.localStorage.setItem("autopr:model-providers", JSON.stringify({
      codex: { connected: true, models: ["gpt-5.5"] },
      grok: { connected: false },
    }));
    statuses.codex = Promise.resolve({ connected: false });
    statuses.grok = Promise.resolve({ connected: false });
    const providers = renderHook(() => useModelProviders(true), { wrapper });
    expect(providers.result.current.connected).toBe(true);
    await waitFor(() => expect(providers.result.current.issue).toBe("disconnected"));
    expect(providers.result.current.connected).toBe(false);
  });
});
