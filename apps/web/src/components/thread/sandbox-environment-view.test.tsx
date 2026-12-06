// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { getFunctionName } from "convex/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { SandboxEnvironmentView } from "./sandbox-environment-view";

const mocks = vi.hoisted(() => ({
  importVariables: vi.fn(async () => ({ importedCount: 1 })),
  removeVariable: vi.fn(async () => null),
  revealVariable: vi.fn(async ({ envName }: { envName: string }): Promise<string> => envName === "TOKEN" ? "token-value" : "postgres://secret"),
}));

vi.mock("convex/react", () => ({
  useQuery: (ref: Parameters<typeof getFunctionName>[0], args: unknown) => {
    if (args === "skip") return undefined;
    const name = getFunctionName(ref);
    if (name === "projects:get") return { projectId: "p1", sandboxEnvironmentVariables: [{ envName: "DATABASE_URL", updatedAt: 1 }, { envName: "TOKEN", updatedAt: 1 }] };
    if (name === "threads:get") return { threadId: "t1", sandboxEnvironmentVariables: [{ envName: "DATABASE_URL", updatedAt: 2 }] };
    return undefined;
  },
  useAction: (ref: Parameters<typeof getFunctionName>[0]) => {
    const name = getFunctionName(ref);
    if (name === "projectActions:importSandboxEnvironmentVariables") return mocks.importVariables;
    if (name === "projectActions:removeSandboxEnvironmentVariable") return mocks.removeVariable;
    return mocks.revealVariable;
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("SandboxEnvironmentView", () => {
  it("drops a reveal that lands after switching to the thread's write-only variables", async () => {
    let finish: (value: string) => void = () => undefined;
    mocks.revealVariable.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    render(<SandboxEnvironmentView projectId="p1" threadId="t1" />);

    fireEvent.click(screen.getByRole("button", { name: "Reveal DATABASE_URL" }));
    fireEvent.click(screen.getByRole("radio", { name: "This thread" }));
    await act(async () => finish("postgres://secret"));

    expect(screen.queryByText("postgres://secret")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Project" }));
    expect(screen.queryByText("postgres://secret")).toBeNull();
  });
});
