// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import { BranchPicker } from "./branch-picker";

it("names the selected branch while the list loads", () => {
  render(<BranchPicker branches={[]} selectedBranch="release/2.4" isLoading disabled={false} emptyLabel="" onBranchChange={vi.fn()} />);

  expect(screen.getByRole("button").textContent).toContain("release/2.4");
});
