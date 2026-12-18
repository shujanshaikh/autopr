// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { PullRequestWorkspace } from "./pull-request-workspace";

vi.mock("#/components/github/open-pull-request-dialog", () => ({ OpenGithubPullRequestDialog: () => null }));
vi.mock("#/components/ai-elements/message", () => ({ MessageResponse: () => null }));
vi.mock("#/components/mobile-sidebar-trigger", () => ({ MobileSidebarTrigger: () => null }));
vi.mock("./pull-request-code-tab", () => ({ PullRequestCodeTab: () => "Changed files" }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("fetches the linked PR first, its files on Diff, and the list on Back", async () => {
  const headSha = "a".repeat(40);
  const views: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const params = new URL(url, "https://autopr.test").searchParams;
    const view = params.get("view") ?? (params.has("number") ? "detail" : "list");
    views.push(view === "files" ? `files@${params.get("headSha")}` : view);
    if (view === "list") return Response.json({ project: { repoFullName: "org/repo" }, pulls: [] });
    if (view === "files") {
      return Response.json({ files: [] });
    }
    if (view === "checks") return Response.json({ checks: [], headSha });
    if (view === "timeline") return Response.json({ timeline: [] });
    return Response.json({ pullRequest: {
      number: 42, title: "Fix parser", htmlUrl: "https://github.com/org/repo/pull/42", state: "closed",
      headSha, headRef: "fix", baseRef: "main", author: { login: "dev" }, labels: [], requestedReviewers: [],
      createdAt: "2026-01-01", updatedAt: "2026-01-02", body: "", changedFiles: 1, additions: 1, deletions: 0,
      comments: 0, reviewComments: 0, commits: 1,
    } });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  render(
    <QueryClientProvider client={client}>
      <PullRequestWorkspace projectId="project" currentPullRequestNumber={42} variant="panel" />
    </QueryClientProvider>,
  );

  await screen.findByText("Fix parser");
  expect(views).not.toContain("list");
  expect(views.some((view) => view.startsWith("files@"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: /^Diff/ }));
  await screen.findByText("Changed files");
  expect(views.filter((view) => view.startsWith("files@"))).toEqual([`files@${headSha}`]);
  fireEvent.click(screen.getByRole("button", { name: "Back to pull requests" }));
  await screen.findByText("No pull requests yet");
  expect(views.at(-1)).toBe("list");
});
