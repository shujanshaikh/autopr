// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PilotDialog } from "#/components/pilot/pilot-dialog";
import { MachinePicker } from "./machine-picker";

const mocks = vi.hoisted(() => ({ devices: undefined as unknown, queries: [] as unknown[] }));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("convex/react", () => ({
  useConvexAuth: () => ({ isAuthenticated: true }),
  useMutation: () => vi.fn(),
  useQuery: (_query: unknown, args: unknown) => {
    if (args === "skip") return undefined;
    mocks.queries.push(args);
    return mocks.devices;
  },
}));

const device = (deviceId: string, name: string) => ({ deviceId, name, online: true, repositories: [] });

let sent: string | undefined;

function Composer() {
  const [deviceId, setDeviceId] = useState<string | undefined>("device-1");
  sent = deviceId;
  return <MachinePicker repoFullName="acme/web" deviceId={deviceId} onDeviceChange={setDeviceId} />;
}

afterEach(() => {
  cleanup();
  mocks.devices = undefined;
  mocks.queries = [];
});

describe("MachinePicker", () => {
  it("drops a chosen device once it is revoked, so the thread starts where the label says", () => {
    const view = render(<Composer />);
    expect(sent).toBe("device-1");

    mocks.devices = [device("device-1", "Studio")];
    view.rerender(<Composer />);
    expect(screen.getByRole("button", { name: "Machine, currently Studio" })).toBeTruthy();
    expect(sent).toBe("device-1");

    mocks.devices = [];
    view.rerender(<Composer />);
    expect(screen.getByRole("button", { name: "Machine, currently Cloud" })).toBeTruthy();
    expect(sent).toBeUndefined();
  });
});

describe("PilotDialog", () => {
  const dialog = (open: boolean) => (
    <PilotDialog
      target={open ? { kind: "create", projectId: "project-1" } : null}
      projects={[{ projectId: "project-1", repoFullName: "acme/web" }]}
      onClose={() => {}}
      onDone={() => {}}
    />
  );

  it("reads the devices only while it is open", () => {
    mocks.devices = [device("device-1", "Studio")];
    const view = render(dialog(false));
    expect(mocks.queries).toHaveLength(0);

    view.rerender(dialog(true));
    expect(screen.getByRole("combobox", { name: "Machine" }).textContent).toContain("Cloud");
    expect(mocks.queries.length).toBeGreaterThan(0);
  });
});
