// @vitest-environment jsdom

import { TooltipProvider } from "@autopr/ui/components/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({ usage: undefined as unknown }));

vi.mock("@workos/authkit-tanstack-react-start/client", () => ({ useAuth: () => ({ user: { id: "user-1" } }) }));
vi.mock("#/lib/fetch-json", () => ({ fetchJson: async () => server.usage }));

const { ComposerContextUsage, ComposerPlanUsage } = await import("./composer-usage");

const show = (children: ReactNode) => render(
  <QueryClientProvider client={new QueryClient()}><TooltipProvider>{children}</TooltipProvider></QueryClientProvider>,
);

afterEach(cleanup);

describe("ComposerPlanUsage", () => {
  it("shows the window that runs out first, rounded down so a used plan never reads as full", async () => {
    server.usage = [{ label: "5h", remaining: 99.6, resetAt: null }, { label: "7d", remaining: 41.9, resetAt: null }];
    show(<ComposerPlanUsage />);
    expect((await screen.findByRole("link")).textContent).toBe("41% left");
  });
});

describe("ComposerContextUsage", () => {
  it("shows the size of the context, and nothing before the first reply", () => {
    show(<ComposerContextUsage messages={[{ id: "u1", role: "user", parts: [] }]} />);
    expect(screen.queryByRole("button")).toBeNull();
    cleanup();
    show(<ComposerContextUsage messages={[{ id: "a1", role: "assistant", parts: [], metadata: { contextUsage: { totalTokens: 281_000, limit: 400_000 } } }]} />);
    expect(screen.getByRole("button").textContent).toBe("281K tokens");
  });
});
