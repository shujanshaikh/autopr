// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  getDesktopPreview: vi.fn(),
  refreshDesktopActivity: vi.fn(),
}));

vi.mock("convex/react", () => ({
  useAction: (action: string) => action === "refreshDesktopActivity"
    ? mocks.refreshDesktopActivity
    : mocks.getDesktopPreview,
}));

vi.mock("@autopr/backend/convex/_generated/api", () => ({
  api: { projectActions: {
    getDesktopPreview: "getDesktopPreview",
    refreshDesktopActivity: "refreshDesktopActivity",
  } },
}));

vi.mock("./sandbox-desktop-view", () => ({
  SandboxDesktopView: ({ url, interactive }: { url?: string; interactive?: boolean }) => (
    <div data-testid="desktop-view">{url ?? "no stream"}{interactive === false ? ":view-only" : ""}</div>
  ),
}));

import { desktopStreamUrl } from "./sandbox-desktop";
import { ThreadComputerPreview } from "./thread-computer-preview";

const STREAM = "https://box-1-desktop.on.boat.dev/stream.html?hostId=1#token=secret";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

function renderActivePreview(projectId = "project-1", activityKey = "computer-1") {
  const rendered = render(<ThreadComputerPreview projectId={projectId} threadId="thread-1" />);
  rendered.rerender(<ThreadComputerPreview projectId={projectId} threadId="thread-1" activityKey={activityKey} />);
  return rendered;
}

beforeEach(() => {
  mocks.getDesktopPreview.mockResolvedValue({ url: STREAM });
  mocks.refreshDesktopActivity.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ThreadComputerPreview", () => {
  it("does not request or mount a desktop without current computer activity", async () => {
    const { rerender } = render(
      <ThreadComputerPreview projectId="project-1" threadId="thread-1" activityKey="historical-run" />,
    );

    expect(screen.queryByRole("complementary", { name: "Live computer preview" })).toBeNull();
    expect(mocks.getDesktopPreview).not.toHaveBeenCalled();

    rerender(<ThreadComputerPreview projectId="project-1" threadId="thread-1" activityKey="run-1" />);
    expect(await screen.findByRole("complementary", { name: "Live computer preview" })).toBeTruthy();
    await waitFor(() => expect(mocks.getDesktopPreview).toHaveBeenCalledOnce());
  });

  it("shows a view-only stream, stays dismissed for that run, and reopens for the next run", async () => {
    const { rerender } = renderActivePreview("project-1", "run-1");

    expect(await screen.findByText(`${STREAM}:view-only`)).toBeTruthy();
    expect(mocks.getDesktopPreview).toHaveBeenCalledWith({ projectId: "project-1", threadId: "thread-1", surface: "desktop" });

    fireEvent.click(screen.getByRole("button", { name: "Close desktop preview" }));
    expect(screen.queryByRole("complementary", { name: "Live computer preview" })).toBeNull();

    rerender(<ThreadComputerPreview projectId="project-1" threadId="thread-1" activityKey="run-1" />);
    expect(screen.queryByRole("complementary", { name: "Live computer preview" })).toBeNull();

    rerender(<ThreadComputerPreview projectId="project-1" threadId="thread-1" activityKey="run-2" />);
    expect(await screen.findByRole("complementary", { name: "Live computer preview" })).toBeTruthy();
  });

  it("keeps each project's pending stream to itself", async () => {
    const projectOne = deferred<{ url: string }>();
    mocks.getDesktopPreview.mockImplementation(({ projectId }: { projectId: string }) =>
      projectId === "project-1" ? projectOne.promise : Promise.resolve({ url: `${STREAM}&project=2` }));
    const { rerender } = renderActivePreview("project-1", "computer-1");
    await waitFor(() => expect(mocks.getDesktopPreview).toHaveBeenCalledWith({ projectId: "project-1", threadId: "thread-1", surface: "desktop" }));

    rerender(<ThreadComputerPreview projectId="project-2" threadId="thread-1" activityKey="computer-2" />);
    expect(await screen.findByText(`${STREAM}&project=2:view-only`)).toBeTruthy();
    await act(async () => projectOne.resolve({ url: `${STREAM}&project=1` }));
    expect(screen.queryByText(`${STREAM}&project=1:view-only`)).toBeNull();
  });

  it("explains a failed open and retries on request", async () => {
    mocks.getDesktopPreview.mockRejectedValueOnce(new Error("Boat did not prepare the desktop stream in time."));
    renderActivePreview();

    expect(await screen.findByText("Boat did not prepare the desktop stream in time.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(`${STREAM}:view-only`)).toBeTruthy();
    expect(mocks.getDesktopPreview).toHaveBeenCalledTimes(2);
  });

  it("keeps the sandbox awake while the stream is open without asking for a new stream", async () => {
    const intervalSpy = vi.spyOn(window, "setInterval");
    renderActivePreview();

    expect(await screen.findByText(`${STREAM}:view-only`)).toBeTruthy();
    const heartbeat = intervalSpy.mock.calls.find(([, delay]) => delay === 60_000)?.[0];
    if (typeof heartbeat !== "function") throw new Error("desktop heartbeat is missing");

    await act(async () => {
      heartbeat();
      await Promise.resolve();
    });

    expect(mocks.refreshDesktopActivity).toHaveBeenCalledExactlyOnceWith({ projectId: "project-1", threadId: "thread-1" });
    expect(mocks.getDesktopPreview).toHaveBeenCalledOnce();
    intervalSpy.mockRestore();
  });
});

describe("desktopStreamUrl", () => {
  it("embeds Boat's stream without its overlay, in the app's theme, and keeps the token fragment", () => {
    const url = new URL(desktopStreamUrl(`${STREAM.replace("#", "&theme=light#")}`, "dark"));
    expect(url.searchParams.get("overlay")).toBe("0");
    expect(url.searchParams.get("theme")).toBe("dark");
    expect(url.searchParams.get("hostId")).toBe("1");
    expect(url.hash).toBe("#token=secret");
  });
});
