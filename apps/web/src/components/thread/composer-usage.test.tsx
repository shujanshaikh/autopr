// @vitest-environment jsdom

import { TooltipProvider } from "@autopr/ui/components/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

vi.mock("@workos/authkit-tanstack-react-start/client", () => ({ useAuth: () => ({ user: { id: "user-1" } }) }));
vi.mock("#/lib/fetch-json", () => ({ fetchJson: async () => [
  { label: "5h", remaining: 99.6, resetAt: null },
  { label: "7d", remaining: 41.9, resetAt: null },
] }));

const { ComposerPlanUsage } = await import("./composer-usage");

it("shows the window that runs out first, rounded down so a used plan never reads as full", async () => {
  render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><ComposerPlanUsage /></TooltipProvider></QueryClientProvider>);
  expect((await screen.findByRole("link")).textContent).toBe("41% left");
});
