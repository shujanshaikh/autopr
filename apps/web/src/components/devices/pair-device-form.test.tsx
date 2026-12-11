// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PairDeviceForm } from "./pair-device-form";

type Pairing = { approved: boolean; machine: { hostname: string; username: string; platform: string; arch: string } } | null;

const mocks = vi.hoisted(() => ({ pairing: null as unknown, fetchJson: vi.fn() }));

vi.mock("convex/react", () => ({ useQuery: (_query: unknown, args: unknown) => args === "skip" ? undefined : mocks.pairing }));
vi.mock("#/lib/fetch-json", () => ({ fetchJson: mocks.fetchJson }));

const waiting: Pairing = { approved: false, machine: { hostname: "studio.local", username: "dev", platform: "darwin", arch: "arm64" } };
const client = new QueryClient();
const form = (code?: string) => <QueryClientProvider client={client}><PairDeviceForm initialCode={code} /></QueryClientProvider>;
const approve = () => screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;

afterEach(() => {
  cleanup();
  mocks.fetchJson.mockReset();
});

describe("PairDeviceForm", () => {
  it("only approves once the user says the machine is theirs", async () => {
    mocks.pairing = waiting;
    mocks.fetchJson.mockResolvedValue({});
    render(form("8sra g9zk"));
    expect(approve().disabled).toBe(true);
    expect((screen.getByLabelText("Device name") as HTMLInputElement).value).toBe("studio");

    fireEvent.click(screen.getByRole("checkbox"));
    expect(approve().disabled).toBe(false);
    await act(async () => fireEvent.click(approve()));

    expect(mocks.fetchJson).toHaveBeenCalledWith("/api/devices/pair", expect.objectContaining({ body: JSON.stringify({ code: "8SRAG9ZK", name: "studio" }) }));
    expect(await screen.findByText(/Go back to the terminal/)).toBeTruthy();
  });

  it("still says approved after the terminal has used the code up", async () => {
    mocks.pairing = waiting;
    mocks.fetchJson.mockResolvedValue({});
    const view = render(form("8SRA-G9ZK"));
    fireEvent.click(screen.getByRole("checkbox"));
    await act(async () => fireEvent.click(approve()));
    mocks.pairing = null;
    view.rerender(form("8SRA-G9ZK"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/Go back to the terminal/)).toBeTruthy();
  });

  it("says when no machine is waiting with the code", () => {
    mocks.pairing = null;
    render(form("8SRA-G9ZK"));
    expect(screen.getByRole("alert").textContent).toMatch(/No machine is waiting/);
  });

  it("says so for a misread code, and stays quiet while one is being typed", () => {
    render(form("8SRA-G9"));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "8SRA-G9O0" } });
    expect(screen.getByRole("alert").textContent).toMatch(/No machine is waiting/);
  });
});
