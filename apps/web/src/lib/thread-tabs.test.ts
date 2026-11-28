import { describe, expect, it } from "vite-plus/test";

import { knownThreadTabs, MAX_THREAD_TABS, parseThreadTabs, withoutThreadTab, withThreadTab } from "#/lib/thread-tabs";

const tab = (threadId: string) => ({ projectId: "p1", threadId });

describe("thread tabs", () => {
  it("opens a thread once and keeps the newest tabs when the strip is full", () => {
    const opened = withThreadTab([tab("a")], tab("b"));
    expect(withThreadTab(opened, tab("a"))).toBe(opened);
    const full = Array.from({ length: MAX_THREAD_TABS }, (_, index) => tab(`t${index}`));
    expect(withThreadTab(full, tab("new")).map((open) => open.threadId)).toEqual([
      ...full.slice(1).map((open) => open.threadId),
      "new",
    ]);
  });

  it("closes a tab and hands back the tab to its right, else its left", () => {
    const tabs = [tab("a"), tab("b"), tab("c")];
    expect(withoutThreadTab(tabs, "b")).toEqual({ tabs: [tab("a"), tab("c")], neighbor: tab("c") });
    expect(withoutThreadTab(tabs, "c").neighbor).toEqual(tab("b"));
    expect(withoutThreadTab([tab("a")], "a")).toEqual({ tabs: [], neighbor: undefined });
  });

  it("drops tabs for threads that no longer exist", () => {
    const tabs = [tab("a"), tab("gone")];
    expect(knownThreadTabs(tabs, new Set(["a", "gone"]))).toBe(tabs);
    expect(knownThreadTabs(tabs, new Set(["a"]))).toEqual([tab("a")]);
  });

  it("reads only well-formed tabs from storage", () => {
    expect(parseThreadTabs(null)).toEqual([]);
    expect(parseThreadTabs("not json")).toEqual([]);
    expect(parseThreadTabs(JSON.stringify([tab("a"), { threadId: 3 }, "x"]))).toEqual([tab("a")]);
  });
});
