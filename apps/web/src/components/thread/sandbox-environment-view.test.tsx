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
  it("reveals a project value only when asked, and hides it again", async () => {
    render(<SandboxEnvironmentView projectId="p1" />);
    expect(screen.queryByText("postgres://secret")).toBeNull();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reveal DATABASE_URL" })));
    expect(mocks.revealVariable).toHaveBeenCalledWith({ projectId: "p1", envName: "DATABASE_URL" });
    expect(screen.getByText("postgres://secret")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Hide DATABASE_URL" }));
    expect(screen.queryByText("postgres://secret")).toBeNull();
  });

  it("saves thread variables to the thread, shows they override the project, and never offers to reveal them", async () => {
    render(<SandboxEnvironmentView projectId="p1" threadId="t1" />);
    fireEvent.click(screen.getByRole("radio", { name: "This thread" }));

    expect(screen.getByText(/overrides the project value/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reveal DATABASE_URL" })).toBeNull();

    fireEvent.change(screen.getByRole("textbox", { name: "Name of variable 1" }), { target: { value: "DEBUG" } });
    fireEvent.change(screen.getByLabelText("Value of DEBUG"), { target: { value: "1" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save variables" })));

    expect(mocks.importVariables).toHaveBeenCalledWith({ projectId: "p1", threadId: "t1", entries: [{ envName: "DEBUG", value: "1" }] });
  });

  it("keeps project-page saves on the project", async () => {
    render(<SandboxEnvironmentView projectId="p1" />);
    expect(screen.queryByRole("radio", { name: "This thread" })).toBeNull();

    fireEvent.change(screen.getByRole("textbox", { name: "Name of variable 1" }), { target: { value: "DEBUG" } });
    fireEvent.change(screen.getByLabelText("Value of DEBUG"), { target: { value: "1" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save variables" })));

    expect(mocks.importVariables).toHaveBeenCalledWith({ projectId: "p1", threadId: undefined, entries: [{ envName: "DEBUG", value: "1" }] });
  });

  it("shows one revealed value at a time", async () => {
    render(<SandboxEnvironmentView projectId="p1" />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reveal DATABASE_URL" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reveal TOKEN" })));

    expect(screen.getByText("token-value")).toBeTruthy();
    expect(screen.queryByText("postgres://secret")).toBeNull();
  });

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
