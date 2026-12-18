// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { ThreadDiffPanel } from "./thread-diff-panel";

vi.mock("convex/react", () => ({
  useAction: () => vi.fn(),
  useMutation: () => vi.fn(),
  useQuery: () => undefined,
}));
vi.mock("@autopr/ui/hooks/use-media-query", () => ({ useMediaQuery: () => false }));
vi.mock("#/components/ai-elements/pierre-diff-view", () => ({ usePierreDiffPreferences: () => ({}) }));
vi.mock("./side-thread-view", () => ({ SideThreadView: () => null }));
vi.mock("./subagent-view", () => ({ SubagentView: () => null }));
vi.mock("#/components/pull-request/pull-request-workspace", () => ({
  PullRequestWorkspace: ({ initialPullRequestNumber }: { initialPullRequestNumber?: number }) => (
    <div>Reviewing #{initialPullRequestNumber}</div>
  ),
}));

afterEach(cleanup);

it("opens the requested pull request when a link first mounts the panel", async () => {
  render(
    <ThreadDiffPanel
      projectId="project"
      threadId="thread"
      open
      entries={[]}
      agentRunning={false}
      onOpenChange={vi.fn()}
      diff={{ diff: undefined, pending: false, refreshing: false, error: undefined, outdated: false, refresh: vi.fn() }}
      diffScope={{ kind: "branch" }}
      onDiffScopeChange={vi.fn()}
      workspaceChangeKey="0:none"
      pullRequestLink={{ number: 42, requestId: 1 }}
    />,
  );

  expect(await screen.findByText("Reviewing #42")).toBeTruthy();
});
