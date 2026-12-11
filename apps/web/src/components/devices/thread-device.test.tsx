// @vitest-environment jsdom

import { getFunctionName } from "convex/server";
import { cleanup, render, screen } from "@testing-library/react";
import { type ComponentProps, use } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ThreadDeviceContext } from "#/lib/devices";
import { ThreadDeviceProvider } from "./thread-device";

const mocks = vi.hoisted(() => ({ results: {} as Record<string, unknown>, queries: [] as string[] }));

vi.mock("convex/react", () => ({
  useConvexAuth: () => ({ isAuthenticated: true }),
  useMutation: () => vi.fn(),
  useQuery: (query: Parameters<typeof getFunctionName>[0], args: unknown) => {
    if (args === "skip") return undefined;
    mocks.queries.push(getFunctionName(query));
    return mocks.results[getFunctionName(query)];
  },
}));

let renders = 0;

function Machine() {
  const device = use(ThreadDeviceContext);
  renders += 1;
  return <p>{device ? `${device.name}, ${device.online ? "online" : "offline"}` : "cloud"}</p>;
}

const child = <Machine />;
const provider = (thread: ComponentProps<typeof ThreadDeviceProvider>["thread"]) => <ThreadDeviceProvider thread={thread}>{child}</ThreadDeviceProvider>;
const device = (deviceId: string, name: string, online = true) => ({ deviceId, name, online });

afterEach(() => {
  cleanup();
  mocks.results = {};
  mocks.queries = [];
  renders = 0;
});

describe("ThreadDeviceProvider", () => {
  it("reads nothing for a thread on the cloud", () => {
    render(provider({}));
    expect(screen.getByText("cloud")).toBeTruthy();
    expect(mocks.queries).toEqual([]);
  });

  it("never calls a device thread a cloud thread while devices load or after a revoke", () => {
    const thread = { deviceId: "device-1" };
    const view = render(provider(thread));
    expect(screen.getByText("Your device, online")).toBeTruthy();

    mocks.results["devices:list"] = [device("device-1", "Studio", false)];
    view.rerender(provider(thread));
    expect(screen.getByText("Studio, offline")).toBeTruthy();

    mocks.results["devices:list"] = [];
    view.rerender(provider(thread));
    expect(screen.getByText("Unpaired device, online")).toBeTruthy();
  });

  it("renders the thread again only when its own device changes", () => {
    const thread = { deviceId: "device-1" };
    mocks.results["devices:list"] = [device("device-1", "Studio"), device("device-2", "Laptop")];
    const view = render(provider(thread));
    expect(renders).toBe(1);

    mocks.results["devices:list"] = [device("device-1", "Studio"), device("device-2", "Laptop", false)];
    view.rerender(provider(thread));
    expect(renders).toBe(1);
  });

  it("gives a shared subagent the device of the thread it runs on", () => {
    mocks.results["threads:get"] = { deviceId: "device-1" };
    mocks.results["devices:list"] = [device("device-1", "Studio")];
    render(provider({ subagent: { parentThreadId: "thread-1", path: "/1", depth: 1, placement: "shared", machineThreadId: "thread-1" } as never }));
    expect(screen.getByText("Studio, online")).toBeTruthy();
  });
});
