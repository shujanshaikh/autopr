// @vitest-environment jsdom

import { CodeView } from "@pierre/diffs/react";
import { cleanup, render } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { ThreadDiffCodeView } from "./thread-diff-code-view";

vi.mock("@pierre/diffs/react", () => ({ CodeView: vi.fn(() => null) }));
vi.mock("#/components/ai-elements/pierre-diff-renderer", () => ({
  PierreDiffWorkerPool: ({ children }: PropsWithChildren) => children,
}));

afterEach(cleanup);

it("reuses unchanged diff items across streaming updates within one thread", () => {
  const branch = { id: "branch", file: "a.ts", patch: "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new\n" };
  const edit = { id: "edit", file: "b.ts", patch: "", oldContent: "before\n", newContent: "after\n" };
  const props = { threadId: "one", viewedEntryIds: new Set<string>(), onViewedChange: vi.fn() };
  const shown = () => vi.mocked(CodeView).mock.lastCall?.[0];
  const items = () => shown()?.items ?? [];
  const view = render(<ThreadDiffCodeView {...props} entries={[branch, edit]} />);
  const first = shown();
  const [original] = items();

  view.rerender(<ThreadDiffCodeView {...props} entries={[branch, { ...edit }]} />);
  expect(shown()?.items).toBe(first?.items);
  expect(shown()?.options).toBe(first?.options);

  const updated = { ...edit, newContent: "updated\n" };
  view.rerender(<ThreadDiffCodeView {...props} entries={[branch, updated]} />);
  expect(items()[0]).toBe(original);
  expect(items()[1]).toMatchObject({ fileDiff: { additionLines: ["updated\n"] } });

  view.rerender(<ThreadDiffCodeView {...props} threadId="two" entries={[branch, updated]} />);
  expect(items()[0]).toMatchObject({ fileDiff: { cacheKey: expect.stringContaining("autopr:two:branch:") } });
});
