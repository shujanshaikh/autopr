// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ getTerminalPreview: vi.fn(), stopHeartbeat: vi.fn(), subscribeDesktopActivity: vi.fn() }));

vi.mock("convex/react", () => ({ useAction: () => mocks.getTerminalPreview }));
vi.mock("@autopr/backend/convex/_generated/api", () => ({
  api: { projectActions: { getTerminalPreview: "getTerminalPreview", refreshDesktopActivity: "refreshDesktopActivity" } },
}));
vi.mock("./sandbox-desktop", () => ({ subscribeDesktopActivity: mocks.subscribeDesktopActivity }));
vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    loadAddon() {}
    open() {}
    focus() {}
    write() {}
    dispose() {}
    onData() { return { dispose() {} }; }
    onResize() { return { dispose() {} }; }
  },
}));

import { SandboxTerminalView } from "./sandbox-terminal-view";

const URL = "wss://box-1-7681.on.boat.dev/ws?_token=secret&arg=%2Fhome%2Fuser%2Frepo";

class FakeSocket {
  static opened: FakeSocket[] = [];
  readonly listeners = new Map<string, (event: unknown) => void>();
  binaryType = "blob";
  readyState = 0;
  constructor(readonly url: string) {
    FakeSocket.opened.push(this);
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, listener);
  }
  removeEventListener(type: string) {
    this.listeners.delete(type);
  }
  send() {}
  close() {}
  emit(type: string) {
    this.readyState = type === "open" ? 1 : 3;
    this.listeners.get(type)?.({});
  }
}

beforeEach(() => {
  FakeSocket.opened = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  mocks.getTerminalPreview.mockResolvedValue({ websocketUrl: URL });
  mocks.subscribeDesktopActivity.mockReturnValue(mocks.stopHeartbeat);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("SandboxTerminalView", () => {
  it("reopens the socket on reconnect even though Boat hands back the same URL", async () => {
    render(<SandboxTerminalView projectId="p1" threadId="t1" active />);
    await waitFor(() => expect(FakeSocket.opened).toHaveLength(1));
    act(() => FakeSocket.opened[0]!.emit("open"));
    act(() => FakeSocket.opened[0]!.emit("close"));

    fireEvent.click(await screen.findByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(FakeSocket.opened).toHaveLength(2));
    expect(FakeSocket.opened[1]!.url).toBe(URL);
    expect(mocks.getTerminalPreview).toHaveBeenCalledTimes(2);
  });

  it("keeps the open session when its tab is hidden and shown again", async () => {
    const { rerender } = render(<SandboxTerminalView projectId="p1" threadId="t1" active />);
    await waitFor(() => expect(FakeSocket.opened).toHaveLength(1));
    act(() => FakeSocket.opened[0]!.emit("open"));

    rerender(<SandboxTerminalView projectId="p1" threadId="t1" active={false} />);
    rerender(<SandboxTerminalView projectId="p1" threadId="t1" active />);

    expect(mocks.getTerminalPreview).toHaveBeenCalledOnce();
    expect(FakeSocket.opened).toHaveLength(1);
    expect(screen.queryByText("Opening secure terminal…")).toBeNull();
  });

  it("still times out a stalled handshake after its tab was hidden and shown again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { rerender } = render(<SandboxTerminalView projectId="p1" threadId="t1" active />);
    await waitFor(() => expect(FakeSocket.opened).toHaveLength(1));
    rerender(<SandboxTerminalView projectId="p1" threadId="t1" active={false} />);
    rerender(<SandboxTerminalView projectId="p1" threadId="t1" active />);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
    expect(screen.queryByText("Opening secure terminal…")).toBeNull();
    vi.useRealTimers();
  });

  it("keeps the sandbox awake while the shell is connected, even with its tab hidden", async () => {
    const { rerender } = render(<SandboxTerminalView projectId="p1" threadId="t1" active />);
    await waitFor(() => expect(FakeSocket.opened).toHaveLength(1));
    expect(mocks.subscribeDesktopActivity).not.toHaveBeenCalled();

    act(() => FakeSocket.opened[0]!.emit("open"));
    expect(mocks.subscribeDesktopActivity).toHaveBeenCalledExactlyOnceWith("p1:t1", expect.any(Function));

    rerender(<SandboxTerminalView projectId="p1" threadId="t1" active={false} />);
    expect(mocks.stopHeartbeat).not.toHaveBeenCalled();

    act(() => FakeSocket.opened[0]!.emit("close"));
    expect(mocks.stopHeartbeat).toHaveBeenCalledOnce();
  });
});
