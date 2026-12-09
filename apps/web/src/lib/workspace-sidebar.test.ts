import { describe, expect, it } from "vite-plus/test";

import {
  partitionSidebarThreads,
  sidebarPullRequestSignal,
  sidebarShortcut,
} from "./workspace-sidebar";
import { THREAD_AUTO_SETTLE_DAYS } from "@autopr/shared/thread-settled";

const DAY_MS = 24 * 60 * 60 * 1_000;
const NOW = 2_000_000_000_000;

function thread(
  overrides: Partial<Parameters<typeof partitionSidebarThreads>[0][number]> = {},
) {
  return {
    threadId: "thread-1",
    projectId: "project-1",
    title: "Fix sidebar",
    createdAt: NOW - DAY_MS,
    updatedAt: NOW - DAY_MS,
    ...overrides,
  };
}

describe("workspace sidebar thread partition", () => {
  it("keeps live work active and auto-settles inactive history", () => {
    const result = partitionSidebarThreads(
      [
        thread({ threadId: "live", run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1" }, updatedAt: NOW - 10 * DAY_MS }),
        thread({
          threadId: "old",
          createdAt: NOW - 8 * DAY_MS,
          updatedAt: NOW - (THREAD_AUTO_SETTLE_DAYS + 1) * DAY_MS,
        }),
      ],
      { search: "", now: NOW },
    );

    expect(result.pinned).toEqual([]);
    expect(result.active.map((item) => item.threadId)).toEqual(["live"]);
    expect(result.settled.map((item) => item.threadId)).toEqual(["old"]);
  });

  it("honors explicit settlement in both directions and settled pull requests", () => {
    const result = partitionSidebarThreads(
      [
        thread({ threadId: "settled", settledOverride: "settled" }),
        thread({
          threadId: "pinned-active",
          settledOverride: "active",
          updatedAt: NOW - 30 * DAY_MS,
        }),
        thread({ threadId: "merged", pullRequest: { imported: { state: "merged" } } }),
      ],
      { search: "", now: NOW },
    );

    expect(result.active.map((item) => item.threadId)).toEqual(["pinned-active"]);
    expect(result.settled.map((item) => item.threadId)).toEqual(["merged", "settled"]);
  });

  it("filters by search across every project before partitioning", () => {
    const result = partitionSidebarThreads(
      [
        thread({ threadId: "match", title: "Invite flow" }),
        thread({ threadId: "other-project", projectId: "project-2", title: "Invite flow" }),
        thread({ threadId: "other-title", title: "Billing" }),
      ],
      { search: "invite", now: NOW },
    );

    expect(result.active.map((item) => item.threadId)).toEqual(["match", "other-project"]);
  });

  it("keeps pins above regular threads and snoozed work ordered by wake time", () => {
    const result = partitionSidebarThreads(
      [
        thread({ threadId: "regular", createdAt: NOW - 100 }),
        thread({ threadId: "first-pin", pinnedAt: NOW - 20 }),
        thread({ threadId: "latest-pin", pinnedAt: NOW - 10 }),
        thread({ threadId: "sleeping", snoozedUntil: NOW + DAY_MS }),
        thread({ threadId: "waking-first", snoozedUntil: NOW + 1_000 }),
        thread({ threadId: "awake", snoozedUntil: NOW - 1, createdAt: NOW }),
      ],
      { search: "", now: NOW },
    );

    expect(result.pinned.map((item) => item.threadId)).toEqual(["latest-pin", "first-pin"]);
    expect(result.active.map((item) => item.threadId)).toEqual(["awake", "regular"]);
    expect(result.snoozed.map((item) => item.threadId)).toEqual(["waking-first", "sleeping"]);
  });
});

describe("sidebarPullRequestSignal", () => {
  const checks = (counts: Partial<{ total: number; passed: number; failed: number; pending: number; truncated: boolean }>) => ({
    total: 3, passed: 0, failed: 0, pending: 0, truncated: false, ...counts,
  });
  const openPullRequest = (summary?: ReturnType<typeof checks>, draft = false) => ({
    gitStatus: { checkedAt: 100, pullRequest: { state: "open", draft, checks: summary } },
  });

  it("stays quiet when the result is unknown, partial, stale, or not mergeable work", () => {
    expect(sidebarPullRequestSignal(openPullRequest(checks({ passed: 3 }), true))).toBeUndefined();
    expect(sidebarPullRequestSignal(openPullRequest())).toBeUndefined();
    expect(sidebarPullRequestSignal(openPullRequest(checks({ total: 0 })))).toBeUndefined();
    expect(sidebarPullRequestSignal(openPullRequest(checks({ passed: 0 })))).toBeUndefined();
    expect(sidebarPullRequestSignal(openPullRequest(checks({ passed: 2, truncated: true })))).toBeUndefined();
    expect(sidebarPullRequestSignal({ ...openPullRequest(checks({ failed: 1 })), pullRequest: { imported: { state: "merged" } } })).toBeUndefined();
    expect(sidebarPullRequestSignal({ ...openPullRequest(checks({ passed: 3 })), gitStatusInvalidatedAt: 200 })).toBeUndefined();
    expect(sidebarPullRequestSignal({})).toBeUndefined();
  });
});

describe("sidebarShortcut", () => {
  it("leaves Option/Alt digits to text fields and ignores modal dialogs", () => {
    const event = (init: Partial<KeyboardEvent>) => ({ key: "", code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init } as KeyboardEvent);
    expect(sidebarShortcut(event({ key: "™", code: "Digit2", altKey: true }), { editable: true, inDialog: false })).toBeUndefined();
    expect(sidebarShortcut(event({ key: "2", code: "Digit2", metaKey: true }), { editable: true, inDialog: false })).toEqual({ kind: "jump", index: 1 });
    expect(sidebarShortcut(event({ key: "O", metaKey: true, shiftKey: true }), { editable: false, inDialog: true })).toBeUndefined();
  });
});
