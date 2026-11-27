// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { GrokConnectPanel } from "./grok-connect-panel";

const flow = {
  flowId: "flow-1",
  userCode: "ABCD-EFGH",
  verificationUrl: "https://x.ai/device?code=ABCD-EFGH",
  expiresAt: Date.now() + 600_000,
  intervalMs: 60_000,
};

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("open", vi.fn());
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(flow)));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("GrokConnectPanel", () => {
  it("resumes a pending authorization after returning to the app", async () => {
    const first = render(
      <GrokConnectPanel status={{ connected: false }} onStatusChange={() => undefined} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Connect Grok" }));
    await screen.findByText("Finish in Grok");

    first.unmount();
    render(<GrokConnectPanel status={{ connected: false }} onStatusChange={() => undefined} />);

    await waitFor(() => expect(screen.getByText("Finish in Grok")).toBeTruthy());
    expect(screen.getByText("ABCD-EFGH")).toBeTruthy();
  });

  it("drops a stored authorization the server no longer knows", async () => {
    window.localStorage.setItem("autopr:grok-device-flow", JSON.stringify({ ...flow, intervalMs: 1 }));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Unknown flow." }, { status: 404 })));
    const onStatusChange = vi.fn();

    render(<GrokConnectPanel status={{ connected: false }} onStatusChange={onStatusChange} />);

    await waitFor(() => expect(onStatusChange).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Connect Grok" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
