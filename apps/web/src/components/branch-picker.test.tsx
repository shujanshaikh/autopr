// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { BranchPicker } from "./branch-picker";

const renderPicker = (selectedBranch: string) => render(
  <BranchPicker branches={[]} selectedBranch={selectedBranch} isLoading disabled={false} emptyLabel="No branches available" onBranchChange={vi.fn()} />,
);

describe("BranchPicker", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("names the selected branch while the list loads", async () => {
    renderPicker("release/2.4");
    const trigger = screen.getByRole("button", { name: "Branch, currently release/2.4" });
    expect(trigger.textContent).toContain("release/2.4");

    fireEvent.click(trigger);
    expect(await screen.findByText("Loading branches")).toBeTruthy();
    expect(screen.queryByText("No matching branches")).toBeNull();
  });

  it("says the list is loading when no branch is known", () => {
    renderPicker("");
    expect(screen.getByRole("button", { name: "Choose a branch" }).textContent).toContain("Loading branches…");
  });
});
