import { describe, expect, it } from "vite-plus/test";

import { knownThreadTabs, MAX_THREAD_TABS, withThreadTab } from "#/lib/thread-tabs";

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

  it("closes only tabs that were looked up and came back missing", () => {
    const tabs = [tab("kept"), tab("deleted"), tab("just-opened")];
    expect(knownThreadTabs(tabs, new Set(["kept", "deleted"]), new Set(["kept"])).map((open) => open.threadId))
      .toEqual(["kept", "just-opened"]);
    expect(knownThreadTabs(tabs, new Set(["kept"]), new Set(["kept"]))).toBe(tabs);
  });
});
