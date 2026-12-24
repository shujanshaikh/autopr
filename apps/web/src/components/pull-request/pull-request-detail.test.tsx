// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { PullRequestDetail } from "./pull-request-detail";

vi.mock("#/components/ai-elements/message", () => ({ MessageResponse: () => null }));
vi.mock("./pull-request-code-tab", () => ({ PullRequestCodeTab: () => "Changed files" }));

type View = "detail" | "timeline" | "checks";
type Call = { view: View; number: number; respond: (response: Response) => Promise<void> };

let calls: Call[];

beforeEach(() => {
  calls = [];
  vi.stubGlobal("fetch", (url: string) => new Promise<Response>((resolve) => {
    const params = new URL(url, "https://autopr.test").searchParams;
    calls.push({
      view: (params.get("view") ?? "detail") as View,
      number: Number(params.get("number")),
      respond: (response) => act(async () => { resolve(response); await vi.advanceTimersByTimeAsync(1); }),
    });
  }));
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const requests = (view: View, number = 42) => calls.filter((call) => call.view === view && call.number === number);

const detail = (number = 42) => Response.json({ pullRequest: {
  number, title: `Change ${number}`, htmlUrl: `https://github.com/org/repo/pull/${number}`, state: "closed",
  headSha: "a".repeat(40), headRef: "fix", baseRef: "main", author: { login: "dev" }, labels: [], requestedReviewers: [],
  createdAt: "2026-01-01", updatedAt: "2026-01-02", body: "", changedFiles: 1, additions: 1, deletions: 0,
  comments: 0, reviewComments: 0, commits: 1,
} });

const approvedBy = (login: string) => Response.json({ timeline: [{
  id: `review:${login}`, kind: "review", createdAt: "2026-01-02", actor: { login }, body: "", state: "approved",
  url: "https://github.com/org/repo/pull/42#review",
}] });

const failure = (status: number, error: string) => Response.json({ error }, { status });

function open(number = 42) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, refetchOnWindowFocus: false } } });
  const view = (shown: number) => (
    <QueryClientProvider client={client}>
      <PullRequestDetail key={shown} projectId="project" number={shown} onOpenInAutoPR={() => undefined} />
    </QueryClientProvider>
  );
  const { rerender } = render(view(number));
  return { show: (next: number) => rerender(view(next)) };
}

it("asks for the timeline without waiting for the detail, and only once", async () => {
  open();
  await waitFor(() => expect(requests("timeline")).toHaveLength(1));
  await requests("timeline")[0]!.respond(approvedBy("maya"));
  expect(requests("checks")).toHaveLength(0);
  await requests("detail")[0]!.respond(detail());

  await screen.findByText("maya");
  expect(screen.queryByText("Loading reviews…")).toBeNull();
  expect(requests("timeline")).toHaveLength(1);
  expect(requests("checks")).toHaveLength(1);
});

it("shows one error for a pull request that cannot be read, and does not retry its timeline", async () => {
  open();
  await waitFor(() => expect(requests("timeline")).toHaveLength(1));
  await requests("timeline")[0]!.respond(failure(404, "Not found."));
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await waitFor(() => expect(requests("detail")).toHaveLength(attempt + 1));
    await requests("detail")[attempt]!.respond(failure(404, "Not found."));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
  }

  expect(await screen.findAllByRole("alert")).toHaveLength(1);
  expect(screen.getByText("Not found.")).toBeTruthy();
  expect(requests("timeline")).toHaveLength(1);
});

it("asks again when the early timeline request failed before the reviews were shown", async () => {
  open();
  await waitFor(() => expect(requests("timeline")).toHaveLength(1));
  await requests("timeline")[0]!.respond(failure(502, "GitHub is down."));
  await requests("detail")[0]!.respond(detail());

  await screen.findByText("Loading reviews…");
  await waitFor(() => expect(requests("timeline")).toHaveLength(2));
  await requests("timeline")[1]!.respond(approvedBy("maya"));
  await screen.findByText("maya");
});

it("still retries a timeline request that fails while the reviews are shown", async () => {
  open();
  await waitFor(() => expect(requests("detail")).toHaveLength(1));
  await requests("detail")[0]!.respond(detail());
  await requests("timeline")[0]!.respond(failure(502, "GitHub is down."));

  expect(screen.getByText("Loading reviews…")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(1_500));
  await waitFor(() => expect(requests("timeline")).toHaveLength(2));
  await requests("timeline")[1]!.respond(approvedBy("maya"));
  await screen.findByText("maya");
});

it("keeps a late timeline out of the pull request opened after it", async () => {
  const { show } = open(1);
  await waitFor(() => expect(requests("timeline", 1)).toHaveLength(1));
  show(2);
  await waitFor(() => expect(requests("timeline", 2)).toHaveLength(1));
  await requests("detail", 2)[0]!.respond(detail(2));
  await requests("timeline", 1)[0]!.respond(approvedBy("first-reviewer"));

  await screen.findByText("Loading reviews…");
  expect(screen.queryByText("first-reviewer")).toBeNull();
  await requests("timeline", 2)[0]!.respond(approvedBy("second-reviewer"));
  await screen.findByText("second-reviewer");
  expect(screen.queryByText("first-reviewer")).toBeNull();
});

it("refreshes the detail and the timeline together", async () => {
  open();
  await waitFor(() => expect(requests("detail")).toHaveLength(1));
  await requests("detail")[0]!.respond(detail());
  await requests("timeline")[0]!.respond(approvedBy("maya"));
  await requests("checks")[0]!.respond(Response.json({ checks: [] }));
  fireEvent.click(screen.getByRole("button", { name: "Refresh pull request" }));

  await waitFor(() => expect(requests("timeline")).toHaveLength(2));
  expect(requests("detail")).toHaveLength(2);
  await requests("timeline")[1]!.respond(approvedBy("noor"));
  await screen.findByText("noor");
});
