import { describe, expect, it } from "vite-plus/test";

import {
  partitionSidebarThreads,
  resolveSnoozePresets,
  resolveNewThreadProjectId,
  sidebarPullRequestSignal,
  sidebarThreadActivity,
  sidebarShortcut,
  steppedThreadIndex,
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
        thread({ threadId: "live", isLive: true, updatedAt: NOW - 10 * DAY_MS }),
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
        thread({ threadId: "merged", githubPullRequestState: "merged" }),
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

  it("keeps running work visible even when an old snooze deadline remains", () => {
    const result = partitionSidebarThreads(
      [thread({ threadId: "running", isLive: true, snoozedUntil: NOW + DAY_MS })],
      { search: "", now: NOW },
    );

    expect(result.active.map((item) => item.threadId)).toEqual(["running"]);
    expect(result.snoozed).toEqual([]);
  });
});

describe("thread snooze presets", () => {
  it("offers short, evening, tomorrow, and next-week wake times", () => {
    const now = new Date(2026, 3, 8, 10, 0, 0, 0);
    const presets = resolveSnoozePresets(now);

    expect(presets.map((preset) => preset.id)).toEqual([
      "hour",
      "three-hours",
      "evening",
      "tomorrow",
      "next-week",
    ]);
    expect(new Date(presets.find((preset) => preset.id === "tomorrow")!.snoozedUntil).getHours()).toBe(9);
    expect(new Date(presets.find((preset) => preset.id === "next-week")!.snoozedUntil).getDay()).toBe(1);
  });

  it("drops this evening when it is less than an hour away", () => {
    const presets = resolveSnoozePresets(new Date(2026, 3, 8, 17, 30, 0, 0));

    expect(presets.map((preset) => preset.id)).not.toContain("evening");
  });
});

describe("new thread project resolution", () => {
  const projects = [{ projectId: "latest" }, { projectId: "active" }];

  it("prefers the route project, then the first project", () => {
    expect(resolveNewThreadProjectId(projects, { activeProjectId: "active" })).toBe("active");
    expect(resolveNewThreadProjectId(projects, { activeProjectId: "gone" })).toBe("latest");
    expect(resolveNewThreadProjectId(projects, {})).toBe("latest");
  });
});

describe("sidebarThreadActivity", () => {
  const autopilot = { enabled: true };

  it("prefers working, then failed, then autopilot needs", () => {
    expect(sidebarThreadActivity({ isLive: true, agentRunIssue: {}, autopilot: { ...autopilot, needsUser: true } })).toBe("working");
    expect(sidebarThreadActivity({ workflowIssue: {}, autopilot: { ...autopilot, needsUser: true } })).toBe("failed");
    expect(sidebarThreadActivity({ autopilot: { ...autopilot, needsUser: true, readiness: { status: "waiting" } } })).toBe("needs_you");
    expect(sidebarThreadActivity({ autopilot: { ...autopilot, readiness: { status: "waiting" } } })).toBe("waiting");
  });

  it("stays idle without an enabled autopilot wait", () => {
    expect(sidebarThreadActivity({})).toBe("idle");
    expect(sidebarThreadActivity({ autopilot: { enabled: false, needsUser: true, readiness: { status: "waiting" } } })).toBe("idle");
    expect(sidebarThreadActivity({ autopilot: { ...autopilot, readiness: { status: "done" } } })).toBe("idle");
  });
});

describe("sidebarPullRequestSignal", () => {
  const checks = (counts: Partial<{ total: number; passed: number; failed: number; pending: number; truncated: boolean }>) => ({
    total: 3, passed: 0, failed: 0, pending: 0, truncated: false, ...counts,
  });
  const openPullRequest = (summary?: ReturnType<typeof checks>, draft = false) => ({
    gitStatus: { checkedAt: 100, pullRequest: { state: "open", draft, checks: summary } },
  });

  it("reports failing, running, and passing checks on an open pull request", () => {
    expect(sidebarPullRequestSignal(openPullRequest(checks({ failed: 1, pending: 1 })))).toBe("failing");
    expect(sidebarPullRequestSignal(openPullRequest(checks({ passed: 1, pending: 2 })))).toBe("checks");
    expect(sidebarPullRequestSignal(openPullRequest(checks({ passed: 3 })))).toBe("ready");
    expect(sidebarPullRequestSignal(openPullRequest(checks({ passed: 2 })))).toBe("ready");
  });

  it("stays quiet when the result is unknown, partial, stale, or not mergeable work", () => {
    expect(sidebarPullRequestSignal(openPullRequest(checks({ passed: 3 }), true))).toBeUndefined();
    expect(sidebarPullRequestSignal(openPullRequest())).toBeUndefined();
    expect(sidebarPullRequestSignal(openPullRequest(checks({ total: 0 })))).toBeUndefined();
    expect(sidebarPullRequestSignal(openPullRequest(checks({ passed: 0 })))).toBeUndefined();
    expect(sidebarPullRequestSignal(openPullRequest(checks({ passed: 2, truncated: true })))).toBeUndefined();
    expect(sidebarPullRequestSignal({ ...openPullRequest(checks({ failed: 1 })), githubPullRequestState: "merged" })).toBeUndefined();
    expect(sidebarPullRequestSignal({ ...openPullRequest(checks({ passed: 3 })), gitStatusInvalidatedAt: 200 })).toBeUndefined();
    expect(sidebarPullRequestSignal({})).toBeUndefined();
  });
});

describe("sidebarShortcut", () => {
  const key = (key: string, init: Partial<Record<"code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey", string | boolean>> = {}) =>
    sidebarShortcut({ key, code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init } as KeyboardEvent);

  it("maps the global thread shortcuts", () => {
    expect(key("k", { metaKey: true })).toEqual({ kind: "search" });
    expect(key("O", { metaKey: true, shiftKey: true })).toEqual({ kind: "new-thread" });
    expect(key(",", { ctrlKey: true })).toEqual({ kind: "settings" });
    expect(key("ArrowDown", { ctrlKey: true, altKey: true })).toEqual({ kind: "step", delta: 1 });
    expect(key("ArrowUp", { metaKey: true, altKey: true })).toEqual({ kind: "step", delta: -1 });
  });

  it("jumps with Cmd/Ctrl or Alt plus a digit, by physical key", () => {
    expect(key("3", { code: "Digit3", metaKey: true })).toEqual({ kind: "jump", index: 2 });
    expect(key("¡", { code: "Digit1", altKey: true })).toEqual({ kind: "jump", index: 0 });
    expect(key("1", { code: "Digit1", metaKey: true, altKey: true })).toBeUndefined();
    expect(key("0", { code: "Digit0", altKey: true })).toBeUndefined();
    expect(key("1", { code: "Digit1" })).toBeUndefined();
  });

  it("leaves Option/Alt digits to text fields and ignores modal dialogs", () => {
    const event = (init: Partial<KeyboardEvent>) => ({ key: "", code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init } as KeyboardEvent);
    expect(sidebarShortcut(event({ key: "™", code: "Digit2", altKey: true }), { editable: true, inDialog: false })).toBeUndefined();
    expect(sidebarShortcut(event({ key: "2", code: "Digit2", metaKey: true }), { editable: true, inDialog: false })).toEqual({ kind: "jump", index: 1 });
    expect(sidebarShortcut(event({ key: "O", metaKey: true, shiftKey: true }), { editable: false, inDialog: true })).toBeUndefined();
  });

  it("ignores plain typing and other chords", () => {
    expect(key("o", { metaKey: true })).toBeUndefined();
    expect(key(",", { metaKey: true, shiftKey: true })).toBeUndefined();
    expect(key("ArrowDown", { metaKey: true })).toBeUndefined();
    expect(key("a")).toBeUndefined();
  });
});

describe("steppedThreadIndex", () => {
  it("steps within the list without wrapping", () => {
    expect(steppedThreadIndex(3, 1, 1)).toBe(2);
    expect(steppedThreadIndex(3, 2, 1)).toBe(2);
    expect(steppedThreadIndex(3, 0, -1)).toBe(0);
  });

  it("starts from an edge when no listed thread is open", () => {
    expect(steppedThreadIndex(3, -1, 1)).toBe(0);
    expect(steppedThreadIndex(3, -1, -1)).toBe(2);
    expect(steppedThreadIndex(0, -1, 1)).toBeUndefined();
  });
});
