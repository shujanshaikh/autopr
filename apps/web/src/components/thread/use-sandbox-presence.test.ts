// @vitest-environment jsdom

import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useSandboxPresence } from "./use-sandbox-presence";

const MINUTE_MS = 60_000;
let startAt = 0;

beforeEach(() => {
  startAt += 24 * 60 * MINUTE_MS;
  vi.useFakeTimers({ now: startAt });
  setVisibility("visible");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function watch(options: Partial<Parameters<typeof useSandboxPresence>[0]> = {}) {
  const ping = vi.fn(async () => null);
  const hook = renderHook((props: Partial<Parameters<typeof useSandboxPresence>[0]>) => useSandboxPresence({
    connected: true, visible: true, agentRunning: false, keepWhileHidden: false, ping, ...options, ...props,
  }), { initialProps: {} });
  return { ...hook, ping };
}
const pass = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};
const setVisibility = (next: DocumentVisibilityState) => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(next);
  fireEvent(document, new Event("visibilitychange"));
};
const moveTo = (clientX: number) => fireEvent(window, new MouseEvent("pointermove", { clientX, clientY: 1 }));
const resume = (result: { current: ReturnType<typeof useSandboxPresence> }) => {
  let slept: boolean | undefined;
  act(() => {
    ({ slept } = result.current.resume());
  });
  return slept;
};

describe("useSandboxPresence", () => {
  it("keeps the sandbox awake while it is used, and stops 10 minutes after the last input", () => {
    const { result, ping } = watch();
    pass(9 * MINUTE_MS);
    fireEvent.keyDown(window, { key: "a" });
    pass(9 * MINUTE_MS);
    expect(result.current.paused).toBe(false);
    pass(MINUTE_MS);
    expect(result.current.paused).toBe(true);
    const pings = ping.mock.calls.length;
    pass(10 * MINUTE_MS);
    expect(ping).toHaveBeenCalledTimes(pings);
  });

  it("stops pinging in a hidden tab, and pauses once the sandbox would be asleep", () => {
    const { result, ping } = watch();
    setVisibility("hidden");
    pass(MINUTE_MS);
    setVisibility("visible");
    expect(result.current.paused).toBe(false);
    expect(ping).toHaveBeenCalledOnce();
    setVisibility("hidden");
    pass(5 * MINUTE_MS);
    setVisibility("visible");
    expect(result.current.paused).toBe(true);
    expect(ping).toHaveBeenCalledOnce();
  });

  it("notices a mouse moving over the remote screen, but not one resting there when the probe appears", () => {
    const { result } = watch();
    moveTo(1);
    pass(8 * MINUTE_MS);
    expect(result.current.probing).toBe(true);
    moveTo(50);
    expect(result.current.probing).toBe(true);
    moveTo(51);
    expect(result.current.probing).toBe(false);
    pass(8 * MINUTE_MS);
    expect(result.current).toMatchObject({ paused: false, probing: true });
  });

  it("keeps a terminal awake behind another tab for 10 minutes, whatever happens elsewhere on the page", () => {
    const { result, ping, rerender } = watch({ keepWhileHidden: true });
    rerender({ visible: false });
    setVisibility("hidden");
    pass(9 * MINUTE_MS);
    expect(ping.mock.calls.length).toBeGreaterThanOrEqual(9);
    fireEvent.keyDown(window, { key: "a" });
    pass(MINUTE_MS);
    expect(result.current.paused).toBe(true);
  });

  it("lets a command that keeps printing run on, for at most an hour", () => {
    const { result } = watch({ keepWhileHidden: true });
    const printFor = (ms: number) => {
      for (let passed = 0; passed < ms; passed += MINUTE_MS) {
        act(() => result.current.noteOutput());
        pass(MINUTE_MS);
      }
    };
    printFor(59 * MINUTE_MS);
    expect(result.current.paused).toBe(false);
    printFor(MINUTE_MS);
    expect(result.current.paused).toBe(true);
  });

  it("never pauses while an agent runs, and counts from the end of the run", () => {
    const { result, ping, rerender } = watch({ agentRunning: true });
    setVisibility("hidden");
    pass(30 * MINUTE_MS);
    setVisibility("visible");
    expect(result.current.paused).toBe(false);
    expect(ping).not.toHaveBeenCalled();
    rerender({ agentRunning: false });
    pass(9 * MINUTE_MS);
    expect(result.current.paused).toBe(false);
    pass(MINUTE_MS);
    expect(result.current.paused).toBe(true);
  });

  it("keeps a terminal going while another view of the sandbox is used", () => {
    const { result } = watch({ keepWhileHidden: true, visible: false });
    watch();
    for (let used = 0; used < 6; used++) {
      pass(5 * MINUTE_MS);
      fireEvent.keyDown(window, { key: "a" });
    }
    expect(result.current.paused).toBe(false);
  });

  it("knows a paused terminal's sandbox stayed awake for an agent, until it sleeps once", () => {
    const { result, rerender } = watch({ keepWhileHidden: true });
    pass(10 * MINUTE_MS);
    rerender({ agentRunning: true });
    pass(30 * MINUTE_MS);
    expect(result.current.paused).toBe(true);
    expect(resume(result)).toBe(false);
    rerender({});
    pass(15 * MINUTE_MS);
    rerender({ agentRunning: true });
    expect(resume(result)).toBe(true);
  });

  it("resumes, and says whether the sandbox has had time to fall asleep", () => {
    const { result } = watch();
    pass(10 * MINUTE_MS);
    expect(resume(result)).toBe(false);
    expect(result.current.paused).toBe(false);
    pass(15 * MINUTE_MS);
    expect(result.current.paused).toBe(true);
    expect(resume(result)).toBe(true);
    expect(result.current.paused).toBe(false);
  });
});
