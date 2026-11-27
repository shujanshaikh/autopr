// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { BranchPicker } from "./branch-picker";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const branches = [
  { name: "main", sha: "a", protected: true },
  { name: "feat/composer", sha: "b", protected: false },
  { name: "local/spike", sha: "c", protected: false, localOnly: true },
];

describe("BranchPicker", () => {
  it("searches branches in the ghost variant and marks the local checkout", async () => {
    const onBranchChange = vi.fn();
    render(
      <BranchPicker
        variant="ghost"
        branches={branches}
        selectedBranch="main"
        defaultBranch="main"
        isLoading={false}
        disabled={false}
        emptyLabel="main"
        onBranchChange={onBranchChange}
        onOpenPullRequest={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Branch, currently main" }));
    expect((await screen.findByRole("option", { name: /local\/spike/ })).textContent).toContain("checked out");
    fireEvent.change(screen.getByPlaceholderText("Search branches"), { target: { value: "feat" } });
    expect(screen.queryByRole("option", { name: /local\/spike/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /feat\/composer/ }));

    expect(onBranchChange).toHaveBeenCalledWith("feat/composer");
  });

  it("keeps the Open GitHub PR entry available while searching", async () => {
    const onOpenPullRequest = vi.fn();
    const onBranchChange = vi.fn();
    render(
      <BranchPicker
        variant="ghost"
        branches={branches}
        selectedBranch="main"
        isLoading={false}
        disabled={false}
        emptyLabel="main"
        onBranchChange={onBranchChange}
        onOpenPullRequest={onOpenPullRequest}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Branch, currently main" }));
    fireEvent.change(await screen.findByPlaceholderText("Search branches"), { target: { value: "zzz" } });
    fireEvent.click(screen.getByRole("option", { name: "Open GitHub PR…" }));

    expect(onOpenPullRequest).toHaveBeenCalledTimes(1);
    expect(onBranchChange).not.toHaveBeenCalled();
  });

  it("keeps Open GitHub PR usable while branch choices are locked", async () => {
    const onOpenPullRequest = vi.fn();
    const onBranchChange = vi.fn();
    render(
      <BranchPicker
        variant="ghost"
        branches={branches}
        selectedBranch="main"
        isLoading={false}
        disabled={false}
        branchesDisabled
        emptyLabel="main"
        onBranchChange={onBranchChange}
        onOpenPullRequest={onOpenPullRequest}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Branch, currently main" }));
    fireEvent.click(await screen.findByRole("option", { name: /feat\/composer/ }));
    fireEvent.click(screen.getByRole("option", { name: "Open GitHub PR…" }));

    expect(onBranchChange).not.toHaveBeenCalled();
    expect(onOpenPullRequest).toHaveBeenCalledTimes(1);
  });
});
