// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { getFunctionName } from "convex/server";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { SubagentView } from "./subagent-view";
import type { ThreadSubagent } from "./thread-subagents";

const mocks = vi.hoisted(() => ({
  draftPrompt: undefined as string | null | undefined,
  queried: [] as Array<{ name: string; args: unknown }>,
  revise: vi.fn(async () => null),
}));

vi.mock("convex/react", () => ({
  useQuery: (ref: Parameters<typeof getFunctionName>[0], args: unknown) => {
    const name = getFunctionName(ref);
    mocks.queried.push({ name, args });
    if (name === "subagents:getDraftPrompt") return mocks.draftPrompt;
    return undefined;
  },
  useMutation: () => mocks.revise,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...props }: { children?: ReactNode }) => <a {...props}>{children}</a>,
}));

vi.mock("./side-thread-view", () => ({
  SideThreadView: ({ threadId }: { threadId: string }) => <div data-testid="side-thread-view">{threadId}</div>,
}));

const link = { threadId: "child-1", path: "1", title: "Audit queries" };

const subagent = (overrides: Partial<ThreadSubagent> = {}): ThreadSubagent => ({
  threadId: "child-1",
  path: "1",
  title: "Audit queries",
  status: "draft",
  placement: undefined,
  provider: "openai",
  model: "gpt-6.2-sol",
  sandboxId: undefined,
  baseBranch: undefined,
  branch: undefined,
  pushed: false,
  issue: undefined,
  subagents: 0,
  pullRequest: undefined,
  updatedAt: 1,
  reportAt: undefined,
  ...overrides,
});

afterEach(() => {
  cleanup();
  mocks.draftPrompt = undefined;
  mocks.queried.length = 0;
  vi.clearAllMocks();
});

describe("SubagentView", () => {
  it("loads a draft prompt on demand via getDraftPrompt and saves revisions", async () => {
    mocks.draftPrompt = "Inspect subagents.tree payload sizes.";
    render(<SubagentView projectId="p1" link={link} subagent={subagent({ status: "draft" })} />);

    expect(mocks.queried).toEqual([{ name: "subagents:getDraftPrompt", args: { threadId: "child-1" } }]);
    expect(screen.getByText("Inspect subagents.tree payload sizes.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit prompt" }));
    const textarea = screen.getByRole("textbox", { name: "Subagent prompt" }) as HTMLTextAreaElement;
    expect(textarea.value).toBe("Inspect subagents.tree payload sizes.");

    fireEvent.change(textarea, { target: { value: "Temporary edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Inspect subagents.tree payload sizes.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit prompt" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Subagent prompt" }), { target: { value: "Updated prompt body." } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    });

    expect(mocks.revise).toHaveBeenCalledWith({ threadId: "child-1", prompt: "Updated prompt body." });
  });

  it("skips getDraftPrompt and renders SideThreadView for non-draft subagents", () => {
    mocks.draftPrompt = "Should not be requested";
    render(<SubagentView projectId="p1" link={link} subagent={subagent({ status: "working", placement: "shared" })} />);

    expect(mocks.queried).toEqual([]);
    expect(screen.getByTestId("side-thread-view").textContent).toBe("child-1");
  });
});
