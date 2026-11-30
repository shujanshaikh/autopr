import { describe, expect, it } from "vite-plus/test";

import { groupPilotThreads } from "./pilot-threads";

const NOW = 1_000_000_000;
const thread = (threadId: string, extra: Record<string, unknown> = {}) =>
  ({ threadId, projectId: "p1", title: threadId, createdAt: NOW, updatedAt: NOW, ...extra });

describe("groupPilotThreads", () => {
  const threads = [
    thread("plain"),
    thread("mobile", { pilot: {}, createdAt: NOW - 2 }),
    thread("old-pilot", { pilot: { archivedAt: NOW }, createdAt: NOW - 1 }),
    thread("login", { pilotThreadId: "mobile", createdAt: NOW - 1 }),
    thread("push", { pilotThreadId: "mobile", createdAt: NOW - 3 }),
    thread("shipped", { pilotThreadId: "mobile", settledOverride: "settled" }),
    thread("orphan", { pilotThreadId: "deleted-pilot" }),
  ];

  it("nests crew under their Pilot and leaves every other thread in the list", () => {
    const { pilots, crewByPilot, plainThreads } = groupPilotThreads(threads, { search: "", now: NOW });
    expect(pilots.map((pilot) => pilot.threadId)).toEqual(["mobile", "old-pilot"]);
    expect(plainThreads.map((plain) => plain.threadId)).toEqual(["plain", "orphan"]);
    expect(crewByPilot.get("mobile")?.visible.map((crew) => crew.threadId)).toEqual(["push", "login"]);
    expect(crewByPilot.get("mobile")?.all).toHaveLength(3);
  });

  it("keeps a Pilot when the search matches one of its crew threads", () => {
    const { pilots, crewByPilot } = groupPilotThreads(threads, { search: "LOGIN", now: NOW });
    expect(pilots.map((pilot) => pilot.threadId)).toEqual(["mobile"]);
    expect(crewByPilot.get("mobile")?.visible.map((crew) => crew.threadId)).toEqual(["login"]);
  });
});
