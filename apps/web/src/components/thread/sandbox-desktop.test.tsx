// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ getDesktopPreview: vi.fn(), refreshDesktopActivity: vi.fn() }));

vi.mock("convex/react", () => ({
  useAction: (action: string) => action === "refreshDesktopActivity" ? mocks.refreshDesktopActivity : mocks.getDesktopPreview,
}));
vi.mock("@autopr/backend/convex/_generated/api", () => ({
  api: { projectActions: { getDesktopPreview: "getDesktopPreview", refreshDesktopActivity: "refreshDesktopActivity" } },
}));

import { useSandboxDesktop } from "./sandbox-desktop";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("useSandboxDesktop", () => {
  it("reuses a stream URL until Boat's sign-in window is nearly over, then asks for a new one", async () => {
    vi.useFakeTimers({ now: 0 });
    mocks.getDesktopPreview.mockResolvedValueOnce({ url: "https://desktop.test/1" }).mockResolvedValueOnce({ url: "https://desktop.test/2" });
    const { result } = renderHook(() => useSandboxDesktop("p1", "t1"));

    await act(() => result.current.load());
    await act(() => result.current.load());
    expect(result.current.desktop.url).toBe("https://desktop.test/1");
    expect(mocks.getDesktopPreview).toHaveBeenCalledOnce();

    vi.setSystemTime(9 * 60_000 + 1);
    await act(() => result.current.load());
    expect(result.current.desktop.url).toBe("https://desktop.test/2");
    expect(mocks.getDesktopPreview).toHaveBeenCalledTimes(2);
  });
});
