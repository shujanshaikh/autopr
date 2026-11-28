// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PullRequestChecks } from "./pull-request-checks";

const HEAD_SHA = "a".repeat(40);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderChecks(onFixChecks?: (checkNames: string[]) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <PullRequestChecks
        projectId="project-1"
        number={42}
        headSha={HEAD_SHA}
        htmlUrl="https://github.com/acme/widget/pull/42"
        onFixChecks={onFixChecks}
      />
    </QueryClientProvider>,
  );
}

describe("PullRequestChecks", () => {
  it("feeds all failing checks or a single failing check back into the thread", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      headSha: HEAD_SHA,
      truncated: false,
      checks: [
        { id: "check:1", checkRunId: 1, name: "typecheck", status: "success", description: "success", url: null },
        { id: "check:2", checkRunId: 2, name: "lint", status: "failure", description: "failure", url: null },
        { id: "check:3", checkRunId: 3, name: "test", status: "failure", description: "failure", url: null },
      ],
    })));
    const onFixChecks = vi.fn();
    renderChecks(onFixChecks);

    fireEvent.click(await screen.findByRole("button", { name: "Fix in thread" }));
    expect(onFixChecks).toHaveBeenCalledWith(["lint", "test"]);

    const fixButtons = screen.getAllByRole("button", { name: "Fix" });
    expect(fixButtons).toHaveLength(2);
    fireEvent.click(fixButtons[1]!);
    expect(onFixChecks).toHaveBeenLastCalledWith(["test"]);
  });

  it("hides fix actions when all checks pass", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      headSha: HEAD_SHA,
      truncated: false,
      checks: [
        { id: "check:1", checkRunId: 1, name: "typecheck", status: "success", description: "success", url: null },
      ],
    })));
    renderChecks(vi.fn());

    fireEvent.click(await screen.findByRole("button", { name: /1 passed/ }));
    await screen.findByText("typecheck");
    expect(screen.queryByRole("button", { name: "Fix in thread" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Fix" })).toBeNull();
  });
});
