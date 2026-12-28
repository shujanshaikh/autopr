import { describe, expect, it } from "vite-plus/test";

import { keepUnchangedThreads } from "./sidebar-threads";

const thread = (threadId: string, extra: Record<string, unknown> = {}) =>
  ({ threadId, updatedAt: 1, pullRequest: { number: 7 }, ...extra });

describe("keepUnchangedThreads", () => {
  it("keeps every unchanged thread when an updated one moves to the top", () => {
    const known = [thread("a"), thread("b"), thread("c")];
    const latest = [thread("c", { updatedAt: 2 }), thread("a"), thread("b")];
    const kept = keepUnchangedThreads(known, latest);

    expect(kept).toEqual(latest);
    expect(kept[0]).not.toBe(known[2]);
    expect(kept[1]).toBe(known[0]);
    expect(kept[2]).toBe(known[1]);
  });

  it("follows added, removed and changed-back threads", () => {
    const known = [thread("a"), thread("b")];
    const renamed = keepUnchangedThreads(known, [thread("a", { title: "New" }), thread("d")]);
    expect(renamed).toEqual([thread("a", { title: "New" }), thread("d")]);
    expect(keepUnchangedThreads(renamed, [thread("a"), thread("b")])).toEqual(known);
  });
});
