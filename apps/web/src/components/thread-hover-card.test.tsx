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

function renderRow({ disabled = false, menuOpen = false } = {}) {
  const handle = createHoverCardHandle<string>();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <HoverCardTrigger handle={handle} payload="thread-1" delay={300} onPointerDown={() => handle.close()} render={<div />}>
        row
        {menuOpen ? <button type="button" data-popup-open="">menu</button> : null}
      </HoverCardTrigger>
      <ThreadHoverCard
        handle={handle}
        disabled={disabled}
        threads={[thread]}
        shortcutThreads={[thread]}
        repoNameOf={() => "widget"}
      />
    </QueryClientProvider>,
  );
  return screen.getByText("row");
}

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function enter(row: HTMLElement) {
  fireEvent.pointerEnter(row, { pointerType: "mouse" });
  fireEvent.mouseEnter(row);
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.thread = {
    agentProvider: "anthropic",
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
  it("shows the thread, its model and its pull request after a short hover", async () => {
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
    const row = renderRow();
    enter(row);
    await wait(200);
    expect(screen.queryByText("Fix PR creation")).toBeNull();
    await wait(400);

    expect(screen.getByText("Fix PR creation")).toBeTruthy();
    expect(screen.getByText("autopr/fix-pr-creation")).toBeTruthy();
    expect(screen.getByText("widget")).toBeTruthy();
    expect(screen.getByText("Claude Opus 5.5")).toBeTruthy();
    expect(screen.getByText("⌘1")).toBeTruthy();
    expect(screen.getByText("fix(web): the Diffs panel shows the thread")).toBeTruthy();
    expect(screen.getByText("Merged")).toBeTruthy();
    expect(screen.getByText("+1,145")).toBeTruthy();
    expect(screen.getByText("-17")).toBeTruthy();
    expect(screen.getByAltText("ada")).toBeTruthy();
  });

  it("keeps the last known pull request title when GitHub cannot be read", async () => {
    respond(() => Response.json({ error: "No access" }, { status: 403 }));
    enter(renderRow());
    await wait(600);
    expect(screen.getByText("Known title")).toBeTruthy();
    expect(screen.getByText("Open")).toBeTruthy();
    expect(screen.queryByText(/^\+/)).toBeNull();
  });

  it("does not open after the row is pressed", async () => {
    respond(() => Response.json({}));
    const row = renderRow();
    enter(row);
    await wait(100);
    fireEvent.pointerDown(row, { pointerType: "mouse" });
    await wait(1_000);
    expect(screen.queryByText("Fix PR creation")).toBeNull();
  });

  it.each([{ disabled: true }, { menuOpen: true }])("stays closed with %o", async (options) => {
    respond(() => Response.json({}));
    enter(renderRow(options));
    await wait(1_000);
    expect(screen.queryByText("Fix PR creation")).toBeNull();
  });
});
