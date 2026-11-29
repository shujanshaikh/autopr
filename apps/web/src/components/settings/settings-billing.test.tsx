// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { SettingsBilling } from "./settings-billing";
import type { WorkspaceSandboxCost } from "./settings-billing";

function cost(overrides: Record<string, unknown> = {}) {
  return {
    _id: "cost-1", projectId: "project-1", sandboxId: "sandbox-1",
    status: "active", sandboxCreatedAt: 0, latestTotalPrice: 0.25,
    ...overrides,
  } as unknown as WorkspaceSandboxCost;
}

describe("sandbox billing counts", () => {
  afterEach(cleanup);

  it("totals Boat's billed amounts and counts active and finalized sandboxes", () => {
    render(<SettingsBilling sandboxCosts={[
      cost(),
      cost({ _id: "active-2", latestTotalPrice: 0.5 }),
      cost({ _id: "gone", status: "finalized", finalTotalPrice: 1 }),
      cost({ _id: "finalizing", status: "pending_finalization", latestTotalPrice: undefined }),
    ]} />);
    expect(screen.getByText("Total spend").nextElementSibling?.textContent).toBe("$1.7500");
    expect(screen.getAllByText("Active")[0]?.nextElementSibling?.textContent).toBe("2");
    expect(screen.getAllByText("Finalized")[0]?.nextElementSibling?.textContent).toBe("1");
    expect(screen.getByText("Finalizing")).toBeDefined();
    expect(screen.getAllByText("Unknown")).toHaveLength(2);
  });
});
