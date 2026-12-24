// @vitest-environment jsdom

import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type Operation = { operationId: string; requestedAction: string; status: string; phaseResults: []; attempt: number };
type Thread = { gitStatus: ThreadGitStatus; gitStatusInvalidatedAt?: number };

const server = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  convex: { thread: undefined as unknown, operation: undefined as unknown },
  fetchJson: vi.fn(),
}));

const subscribe = (listener: () => void) => {
  server.listeners.add(listener);
  return () => server.listeners.delete(listener);
};

vi.mock("convex/react", () => ({
  useQuery: () => useSyncExternalStore(subscribe, () => server.convex.operation),
  useMutation: () => vi.fn(),
}));
vi.mock("#/lib/fetch-json", () => ({ fetchJson: server.fetchJson }));
vi.mock("#/components/thread/thread-git-operation-progress", () => ({
  ThreadGitOperationProgress: ({ operation }: { operation: Operation }) => <p>operation {operation.status}</p>,
}));

import { useThreadGitStatus } from "#/lib/thread-git-status-query";

import { ThreadCommitButton } from "./thread-commit-button";
import { ThreadHeaderMenu } from "./thread-header-menu";

const ids = { projectId: "project", threadId: "thread" };
const pullRequest = { number: 7, title: "Change", url: "https://github.com/o/r/pull/7", state: "open", draft: false } as const;
const uncommitted: ThreadGitStatus = {
  isRepo: true,
  currentBranch: "autopr/change",
  detachedHead: false,
  baseBranch: "main",
  hasWorkingTreeChanges: true,
  changedFiles: [{ path: "a.ts", indexStatus: " ", workingTreeStatus: "M" }],
  changedFilesTruncated: false,
  hasRemote: true,
  hasUpstream: true,
  remoteStatus: "available",
  aheadCount: 0,
  behindCount: 0,
  aheadOfBaseCount: 0,
  diverged: false,
  localHeadSha: "aaaaaaa",
  remoteHeadSha: "aaaaaaa",
  kind: "uncommitted",
  checkedAt: 0,
};
const committed: Partial<ThreadGitStatus> = {
  hasWorkingTreeChanges: false,
  changedFiles: [],
  aheadCount: 1,
  aheadOfBaseCount: 1,
  localHeadSha: "bbbbbbb",
  kind: "ahead",
};
const pushed: Partial<ThreadGitStatus> = { aheadCount: 0, remoteHeadSha: "bbbbbbb", kind: "synchronized" };

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let machine: ThreadGitStatus;
let operating: boolean;
let refreshes: { duringOperation: boolean }[];
let refresh: () => Promise<{ status: ThreadGitStatus }>;
let operate: () => Promise<unknown>;

function publish(change: { thread?: Partial<Thread>; operation?: Partial<Operation> }) {
  const { thread, operation } = server.convex as { thread: Thread; operation?: Operation };
  server.convex = {
    thread: { ...thread, ...change.thread },
    operation: change.operation ? { ...operation, ...change.operation } : operation,
  };
  for (const listener of server.listeners) listener();
}

async function phase(change: Partial<ThreadGitStatus>) {
  await pause(20);
  machine = { ...machine, ...change };
  publish({ thread: { gitStatusInvalidatedAt: Date.now() } });
  await pause(20);
}

const fail = async () => {
  await pause(20);
  publish({ operation: { status: "failed" } });
  throw new Error("Git operation failed.");
};

function Composer({ thread, enabled }: { thread: Thread; enabled: boolean }) {
  const { data } = useThreadGitStatus({ ...ids, thread, enabled });
  return <output>{data?.localHeadSha} {data?.kind}</output>;
}

function ThreadPage({ enabled = true }: { enabled?: boolean }) {
  const thread = useSyncExternalStore(subscribe, () => server.convex.thread) as Thread;
  return (
    <>
      <ThreadCommitButton {...ids} thread={thread} gitStatusEnabled={enabled} />
      <ThreadHeaderMenu {...ids} thread={thread} title="Thread" gitStatusEnabled={enabled} changesOpen={false} onChangesOpenChange={() => {}} />
      <Composer thread={thread} enabled={enabled} />
    </>
  );
}

function openPage() {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, refetchOnWindowFocus: false } } });
  const page = (enabled = true) => <QueryClientProvider client={client}><ThreadPage enabled={enabled} /></QueryClientProvider>;
  const view = render(page());
  return { ...view, setEnabled: (enabled: boolean) => view.rerender(page(enabled)) };
}

function commitAndPush() {
  fireEvent.click(screen.getByRole("button", { name: /^Push to PR/ }));
  fireEvent.click(screen.getByRole("button", { name: "Commit & push" }));
}

const settled = () => act(() => pause(250));
const busyButton = () => screen.queryByRole("button", { name: /…$/ });
const shownStatus = () => screen.getByRole("status", { hidden: true }).textContent;

beforeEach(() => {
  const now = Date.now();
  machine = { ...uncommitted, pullRequest };
  operating = false;
  refreshes = [];
  server.convex = { thread: { gitStatus: { ...machine, checkedAt: now }, gitStatusInvalidatedAt: now - 1 }, operation: undefined };
  refresh = async () => {
    const status = { ...machine, checkedAt: Date.now() };
    await pause(40);
    publish({ thread: { gitStatus: status } });
    return { status };
  };
  server.fetchJson.mockImplementation(async (_url: string, options: { method?: string; body?: string }) => {
    if (options.method !== "POST") {
      refreshes.push({ duringOperation: operating });
      return refresh();
    }
    const { action, operationId } = JSON.parse(options.body!) as { action: string; operationId: string };
    publish({ operation: { operationId, requestedAction: action, status: "running", phaseResults: [], attempt: 1 } });
    operating = true;
    try {
      return await operate();
    } finally {
      operating = false;
    }
  });
});

afterEach(() => {
  cleanup();
  server.listeners.clear();
  vi.clearAllMocks();
});

describe("Git status around a Git operation", () => {
  it("refreshes once after a commit and push, and stays busy until the new status is shown", async () => {
    operate = async () => {
      await phase(committed);
      await phase(pushed);
      publish({ operation: { status: "succeeded" } });
      return { status: "succeeded" };
    };
    openPage();
    commitAndPush();
    await waitFor(() => expect(busyButton()).not.toBeNull());
    await waitFor(() => expect(busyButton()).toBeNull());
    expect(screen.getByRole("button", { name: "PR #7 (View PR)" })).toBeTruthy();
    expect(shownStatus()).toBe("bbbbbbb synchronized");
    await settled();
    expect(refreshes).toEqual([{ duringOperation: false }]);
  });

  it("refreshes once after committing, pushing and creating a pull request", async () => {
    machine = { ...uncommitted };
    publish({ thread: { gitStatus: { ...machine, checkedAt: Date.now() } } });
    operate = async () => {
      await phase(committed);
      await phase(pushed);
      await phase({ pullRequest });
      publish({ operation: { status: "succeeded" } });
      return { status: "succeeded" };
    };
    openPage();
    fireEvent.click(screen.getByRole("button", { name: /^Create PR/ }));
    await waitFor(() => expect(busyButton()).not.toBeNull());
    await waitFor(() => expect(busyButton()).toBeNull());
    expect(screen.getByRole("button", { name: "PR #7 (View PR)" })).toBeTruthy();
    await settled();
    expect(refreshes).toEqual([{ duringOperation: false }]);
  });

  it("refreshes once when the operation fails before the commit", async () => {
    operate = async () => {
      machine = { ...machine, changedFiles: [...machine.changedFiles, { path: "b.ts", indexStatus: "?", workingTreeStatus: "?" }] };
      return fail();
    };
    openPage();
    commitAndPush();
    await settled();
    expect(busyButton()).toBeNull();
    expect(screen.getByRole("button", { name: /^Push to PR, 2 files/ })).toBeTruthy();
    expect(refreshes).toEqual([{ duringOperation: false }]);
  });

  it("refreshes once when the push fails after the commit", async () => {
    operate = async () => {
      await phase(committed);
      return fail();
    };
    openPage();
    commitAndPush();
    await settled();
    expect(busyButton()).toBeNull();
    expect(screen.getByRole("button", { name: /^Push to PR, 1 commit/ })).toBeTruthy();
    expect(shownStatus()).toBe("bbbbbbb ahead");
    expect(refreshes).toEqual([{ duringOperation: false }]);
  });

  it("does not accept a refresh that started before a failed operation", async () => {
    publish({ thread: { gitStatusInvalidatedAt: Date.now() + 1 } });
    let finishFirstRefresh = () => {};
    const firstRefresh = new Promise<void>((resolve) => { finishFirstRefresh = resolve; });
    refresh = async () => {
      const status = { ...machine, checkedAt: Date.now() + 2 };
      if (refreshes.length === 1) await firstRefresh;
      return { status };
    };
    operate = async () => {
      machine = { ...machine, changedFiles: [], hasWorkingTreeChanges: false };
      setTimeout(finishFirstRefresh, 100);
      return fail();
    };
    openPage();
    expect(refreshes).toHaveLength(1);
    commitAndPush();
    await settled();
    expect(screen.getByRole("button", { name: "PR #7 (View PR)" })).toBeTruthy();
    expect(refreshes).toHaveLength(2);
  });

  it("becomes usable again when the refresh fails", async () => {
    refresh = async () => {
      await pause(20);
      throw new Error("Could not refresh Git status.");
    };
    operate = fail;
    openPage();
    commitAndPush();
    await settled();
    expect(busyButton()).toBeNull();
    expect(refreshes).toHaveLength(1);
  });

  it("waits for the machine to be readable before refreshing", async () => {
    operate = async () => {
      await phase(committed);
      await phase(pushed);
      publish({ operation: { status: "succeeded" } });
      return { status: "succeeded" };
    };
    const { setEnabled } = openPage();
    commitAndPush();
    setEnabled(false);
    await settled();
    expect(busyButton()).toBeNull();
    expect(refreshes).toHaveLength(0);
    setEnabled(true);
    await settled();
    expect(shownStatus()).toBe("bbbbbbb synchronized");
    expect(refreshes).toHaveLength(1);
  });
});
