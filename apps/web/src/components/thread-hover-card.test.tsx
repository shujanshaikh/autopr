// @vitest-environment jsdom

import { createHoverCardHandle, HoverCardTrigger } from "@autopr/ui/components/hover-card";
import type { ThreadListRow } from "@autopr/backend/convex/lib/threadListRow";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ thread: undefined as unknown }));

vi.mock("convex/react", () => ({ useQuery: () => mocks.thread }));
vi.mock("@workos/authkit-tanstack-react-start/client", () => ({
  useAuth: () => ({ user: { id: "user-1", firstName: "Ada" } }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, search, onClick }: { children?: ReactNode; search: { number: number }; onClick: () => void }) => (
    <a href={`#${search.number}`} onClick={onClick}>{children}</a>
  ),
}));

import { ThreadHoverCard } from "./thread-hover-card";

const thread = {
  threadId: "thread-1",
  projectId: "project-1",
  title: "Fix PR creation",
  createdAt: 1,
  updatedAt: 1,
  activity: "idle",
  agentProvider: "anthropic",
  featureBranch: "autopr/fix-pr-creation",
  pullRequest: { number: 123, url: "https://github.com/acme/widget/pull/123" },
} as ThreadListRow;

const catalog = {
  anthropic: { models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5", reasoningEfforts: [] }] },
  openai: { models: [] },
};

function respond(pullRequest: () => Response) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    String(url).includes("/pulls") ? pullRequest() : Response.json({ keys: {}, catalog })));
}

async function hoverRow(menu?: ReactNode) {
  const handle = createHoverCardHandle<string>();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <HoverCardTrigger handle={handle} payload="thread-1" render={<div />}>row{menu}</HoverCardTrigger>
      <ThreadHoverCard handle={handle} disabled={false} threads={[thread]} shortcutThreads={[thread]} repoNameOf={() => "widget"} />
    </QueryClientProvider>,
  );
  const row = screen.getByText("row");
  fireEvent.pointerEnter(row, { pointerType: "mouse" });
  fireEvent.mouseEnter(row);
  await act(() => vi.advanceTimersByTimeAsync(1_000));
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.thread = {
    agentModel: "claude-opus-5-5",
    gitStatus: { pullRequest: { number: 123, title: "Known title", state: "open", draft: false } },
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("ThreadHoverCard", () => {
  it("shows the thread, its model and its pull request on hover", async () => {
    respond(() => Response.json({
      pullRequest: {
        number: 123,
        title: "fix(web): the Diffs panel shows the thread",
        state: "closed",
        mergedAt: "2026-12-01T00:00:00Z",
        additions: 1145,
        deletions: 17,
        author: { login: "ada", avatarUrl: "https://example.com/ada.png" },
      },
    }));
    await hoverRow();

    expect(screen.getByText("Fix PR creation")).toBeTruthy();
    expect(screen.getByText("autopr/fix-pr-creation")).toBeTruthy();
    expect(screen.getByText("widget")).toBeTruthy();
    expect(screen.getByText("Claude Opus 5.5")).toBeTruthy();
    expect(screen.getByText("⌘1")).toBeTruthy();
    expect(screen.getByText("fix(web): the Diffs panel shows the thread")).toBeTruthy();
    expect(screen.getByText("Merged")).toBeTruthy();
    expect(screen.getByText("+1,145")).toBeTruthy();
    expect(screen.getByText("-17")).toBeTruthy();
    expect(screen.getByTitle("ada")).toBeTruthy();
  });

  it("keeps the last known pull request title when GitHub cannot be read", async () => {
    respond(() => Response.json({ error: "No access" }, { status: 403 }));
    await hoverRow();
    expect(screen.getByText("Known title")).toBeTruthy();
    expect(screen.getByText("Open")).toBeTruthy();
    expect(screen.queryByText(/^\+/)).toBeNull();
  });

  it("stays closed while the row's menu is open", async () => {
    respond(() => Response.json({}));
    await hoverRow(<button type="button" data-popup-open="">menu</button>);
    expect(screen.queryByText("Fix PR creation")).toBeNull();
  });
});
