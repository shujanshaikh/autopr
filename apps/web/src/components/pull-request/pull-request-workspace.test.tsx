// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { GithubPullRequestListItem } from "#/lib/github-api";
import { PullRequestWorkspace } from "./pull-request-workspace";

vi.mock("#/components/github/open-pull-request-dialog", () => ({ OpenGithubPullRequestDialog: () => null }));
vi.mock("#/components/ai-elements/message", () => ({ MessageResponse: () => null }));
vi.mock("#/components/mobile-sidebar-trigger", () => ({ MobileSidebarTrigger: () => null }));
vi.mock("./pull-request-code-tab", () => ({ PullRequestCodeTab: () => "Changed files" }));

const project = { projectId: "project", repoFullName: "org/repo", githubUrl: "https://github.com/org/repo" };

function pull(number: number, state: "open" | "draft" | "merged" | "closed"): GithubPullRequestListItem {
  return {
    id: number, number, title: `Change ${number}`, htmlUrl: `https://github.com/org/repo/pull/${number}`, user: "dev",
    state: state === "open" || state === "draft" ? "open" : "closed", draft: state === "draft",
    updatedAt: new Date(Date.UTC(2026, 0, 1) + number * 60_000).toISOString(), headRef: `change-${number}`, baseRef: "main",
    ...(state === "merged" ? { mergedAt: "2026-01-03" } : {}),
  };
}

const openList = (pulls: GithubPullRequestListItem[], totals: { open?: number; merged: number; closed: number }, latestNumber?: number) =>
  ({ project, pulls, totals: { open: pulls.length, ...totals }, latestNumber });

function openPage(open: Response | Promise<Response>, onSelectPullRequest?: (number: number | undefined) => void) {
  let finishAll!: (response: Response) => void;
  const all = new Promise<Response>((resolve) => { finishAll = resolve; });
  vi.stubGlobal("fetch", async (url: string) => (url.includes("state=open") ? open : all));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  render(
    <QueryClientProvider client={client}>
      <PullRequestWorkspace projectId="project" onSelectPullRequest={onSelectPullRequest} />
    </QueryClientProvider>,
  );
  return (pulls: GithubPullRequestListItem[]) => finishAll(Response.json({ project, pulls }));
}

const filters = () => within(screen.getByRole("group", { name: "Filter pull requests" }));
const chips = () => filters().getAllByRole("button").map((button) => button.textContent);
const rows = () => screen.queryAllByText(/^Change /).map((row) => row.textContent);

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
    if (view === "list") return Response.json(params.has("state") ? openList([], { merged: 0, closed: 0 }) : { project, pulls: [] });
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

it("shows open pull requests, every count and the latest one before the full list arrives", async () => {
  const onSelect = vi.fn();
  const finishAll = openPage(Response.json(openList([pull(7, "open"), pull(5, "draft")], { merged: 2, closed: 1 }, 9)), onSelect);

  await screen.findByText("Change 7");
  const early = chips();
  expect(early).toEqual(["Open1", "Draft1", "Merged2", "Closed1", "All5"]);
  fireEvent.click(screen.getByRole("button", { name: /Open most recent/ }));
  expect(onSelect).toHaveBeenLastCalledWith(9);

  fireEvent.click(filters().getByRole("button", { name: /^Merged/ }));
  expect(rows()).toEqual([]);
  expect(screen.queryByText(/No .*pull requests/)).toBeNull();

  finishAll([pull(9, "merged"), pull(8, "closed"), pull(7, "open"), pull(5, "draft"), pull(3, "merged")]);
  await screen.findByText("Change 9");
  expect(rows()).toEqual(["Change 9", "Change 3"]);
  expect(chips()).toEqual(early);
  fireEvent.click(filters().getByRole("button", { name: /^All/ }));
  fireEvent.click(screen.getByRole("button", { name: "Search pull requests" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "change-8" } });
  expect(rows()).toEqual(["Change 8"]);
});

it("does not call a repository empty until the full list says so", async () => {
  const finishAll = openPage(Response.json(openList([], { merged: 0, closed: 0 })));
  await screen.findByRole("group", { name: "Filter pull requests" });
  expect(screen.queryByText(/No .*pull requests/)).toBeNull();
  finishAll([]);
  await screen.findByText("No pull requests yet");
});

it("keeps old open pull requests that the full list no longer reaches", async () => {
  const first = Array.from({ length: 100 }, (_, index) => pull(300 - index, "open"));
  const finishAll = openPage(Response.json(openList([...first.slice(0, 99), pull(1, "open")], { open: 130, merged: 900, closed: 0 }, 300)));
  await screen.findByText("Change 1");
  expect(chips()[0]).toBe("Open100+");
  finishAll([...first, pull(150, "open"), pull(149, "merged")]);
  await screen.findByText("Change 150");
  expect(rows()).toHaveLength(102);
  expect(rows().slice(-2)).toEqual(["Change 150", "Change 1"]);
  expect(chips()).toEqual(["Open102+", "Draft0+", "Merged900", "Closed0", "All1K"]);
});

it.each([
  { open: 2, counts: ["Open1", "Draft0", "Merged1", "Closed0", "All2"] },
  { open: 130, counts: ["Open1+", "Draft0+", "Merged0", "Closed0", "All130"] },
])("moves a pull request merged between the two requests out of Open ($open open)", async ({ open, counts }) => {
  const finishAll = openPage(Response.json(openList([pull(2, "open"), pull(1, "open")], { open, merged: 0, closed: 0 }, 2)));
  await screen.findByText("Change 2");
  finishAll([{ ...pull(2, "merged"), updatedAt: "2026-01-02T00:00:00.000Z" }, pull(1, "open")]);
  await waitFor(() => expect(rows()).toEqual(["Change 1"]));
  expect(chips()).toEqual(counts);
  fireEvent.click(filters().getByRole("button", { name: /^Merged/ }));
  expect(rows()).toEqual(["Change 2"]);
});

it("adds a pull request opened between the two requests", async () => {
  const finishAll = openPage(Response.json(openList([pull(1, "open")], { merged: 0, closed: 0 }, 1)));
  await screen.findByText("Change 1");
  finishAll([pull(2, "open"), pull(1, "open")]);
  await screen.findByText("Change 2");
  expect(rows()).toEqual(["Change 2", "Change 1"]);
  expect(chips()[0]).toBe("Open2");
});

it("loads the list when an older server answers without totals", async () => {
  const finishAll = openPage(Response.json({ project, pulls: [pull(2, "open"), pull(1, "merged")] }));
  finishAll([pull(2, "open"), pull(1, "merged")]);
  await screen.findByText("Change 2");
  expect(chips()).toEqual(["Open1", "Draft0", "Merged1", "Closed0", "All2"]);
});

it("still loads the list when the open request fails", async () => {
  const finishAll = openPage(Response.json({ error: "Unavailable" }, { status: 502 }));
  finishAll([pull(2, "open"), pull(1, "merged")]);
  await screen.findByText("Change 2");
  await waitFor(() => expect(chips()).toEqual(["Open1", "Draft0", "Merged1", "Closed0", "All2"]));
});

it("keeps open pull requests on screen when the full list fails, and says so elsewhere", async () => {
  vi.stubGlobal("fetch", async (url: string) => (url.includes("state=open")
    ? Response.json(openList([pull(2, "open")], { merged: 1, closed: 0 }, 2))
    : Response.json({ error: "Unavailable" }, { status: 502 })));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PullRequestWorkspace projectId="project" />
    </QueryClientProvider>,
  );
  await screen.findByText("Change 2");
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(filters().getByRole("button", { name: /^Merged/ }));
  await screen.findByRole("alert");
  expect(screen.queryByText(/No .*pull requests/)).toBeNull();
});
