import { describe, expect, it } from "@effect/vitest";
import type { ToolExecutionOptions } from "ai";
import { Effect, Fiber, Layer } from "effect";
import sharp from "sharp";
import { vi } from "vite-plus/test";

import { COMPUTER_METADATA_PREFIX } from "@autopr/shared/agent-contract";
import { ComputerUse } from "../sandbox/computer-use";
import type { SandboxDesktop, SandboxSession } from "../sandbox/handle";
import { advance, fakeHandle, fakeSession, flush, sandboxesWithSession } from "../test/sandboxes";
import { computerInputSchema, makeCuaComputerTool, type CuaComputerToolOptions } from "./computer";
import { CuaGateway, CuaGatewayError, type CuaClient } from "./cua-client";

type ToolOutput = { type: "content"; value: Array<{ type: string; text?: string }> };

function metadata(result: unknown): Record<string, unknown> {
  const item = (result as ToolOutput).value.find((entry) => entry.text?.startsWith(COMPUTER_METADATA_PREFIX));
  if (!item?.text) throw new Error("computer metadata is missing");
  return JSON.parse(item.text.slice(COMPUTER_METADATA_PREFIX.length)) as Record<string, unknown>;
}

function observationId(result: unknown): string {
  const screenshot = metadata(result).screenshot as Record<string, unknown>;
  if (typeof screenshot.id !== "string") throw new Error("observation ID is missing");
  return screenshot.id;
}

const accepts = (value: unknown) => {
  const result = computerInputSchema["~standard"].validate(value);
  if (result instanceof Promise) throw new Error("expected synchronous validation");
  return result.issues === undefined;
};

describe("CUA computer tool input", () => {
  it("exposes one strict CUA action instead of legacy batches", () => {
    expect(accepts({ type: "screenshot" })).toBe(true);
    expect(accepts({ actions: [{ type: "screenshot" }] })).toBe(false);
    expect(accepts({ type: "click", observationId: "obs-1-abcdef123456", x: 10, y: 20 })).toBe(true);
    expect(accepts({ type: "click", x: 10, y: 20 })).toBe(false);
  });

  it("accepts CUA crops, window zoom, full drag paths, and clipboard actions", () => {
    expect(accepts({ type: "screenshot", region: { x: 10, y: 20, width: 300, height: 200 } })).toBe(true);
    expect(accepts({ type: "screenshot", windowId: 42 })).toBe(true);
    expect(accepts({
      type: "drag",
      observationId: "obs-1-abcdef123456",
      path: [{ x: 10, y: 20 }, { x: 20, y: 35 }, { x: 40, y: 50 }],
    })).toBe(true);
    expect(accepts({ type: "clipboard_write", text: "hello" })).toBe(true);
  });

  it("keeps browser targets and screenshot formats constrained", () => {
    expect(accepts({ type: "open_url", url: "http://localhost:3000/project/1" })).toBe(true);
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "localhost:3000"]) {
      expect(accepts({ type: "open_url", url })).toBe(false);
    }
    expect(accepts({ type: "screenshot", format: "webp" })).toBe(false);
  });

  it("describes every action to the model as JSON Schema", () => {
    const schema = computerInputSchema["~standard"].jsonSchema.input({ target: "draft-07" }) as { anyOf?: unknown[] };
    expect(schema.anyOf).toHaveLength(23);
    expect(JSON.stringify(schema)).toContain("Exact observation ID from the latest returned screenshot.");
  });
});

const options: ToolExecutionOptions<Record<string, never>> = { toolCallId: "call", messages: [], context: {} };

/** The tool on a fake CUA client and desktop; returns the mocks to assert on. */
async function setup(computerOptions: CuaComputerToolOptions = {}) {
  const imageData = (await sharp({ create: { width: 100, height: 80, channels: 3, background: "#111111" } }).png().toBuffer())
    .toString("base64");
  const desktopState = (screen = { width: 100, height: 80 }) => ({
    success: true,
    image_data: imageData,
    screen_width: screen.width,
    screen_height: screen.height,
    screenshot_width: 100,
    screenshot_height: 80,
  });
  const command = vi.fn(async (name: string, _params?: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (name === "get_desktop_state") return desktopState();
    if (name === "get_cursor_position") return { success: true, position: { x: 20, y: 30 } };
    if (name === "get_screen_size") return { success: true, size: { width: 100, height: 80 } };
    return { success: true, effect: "confirmed" };
  });
  const ensureReady = vi.fn(async () => ({
    status: "ok" as const,
    os_type: "linux",
    backend: "cua-driver" as const,
    cursor: { available: true, enabled: true, capabilities: [] },
  }));
  const fail = (cause: unknown) => new CuaGatewayError({ message: cause instanceof Error ? cause.message : String(cause), cause });
  const client: CuaClient = {
    command: (name, params) =>
      Effect.tryPromise({ try: () => command(name, params), catch: fail }).pipe(Effect.map((result) => ({ ...result, success: true as const }))),
    supports: (name) => Effect.succeed(name === "get_desktop_state"),
    inspect: Effect.succeed({ status: "ok", os_type: "linux" }),
    ensureReady: Effect.tryPromise({ try: ensureReady, catch: fail }),
  };
  const clients = vi.fn(() => Effect.succeed(client));
  const getStatus = vi.fn(() => Effect.succeed<string | undefined>("active"));
  const stopRecording = vi.fn(() => Effect.succeed({ id: "recording-1", status: "completed" }));
  const desktop = {
    computerUse: { start: Effect.void, status: Effect.suspend(getStatus) },
    recordings: {
      start: vi.fn(() => Effect.succeed({ id: "recording-1", status: "started" })),
      stop: stopRecording,
      get: vi.fn(() => Effect.succeed({ id: "recording-1", status: "completed" })),
      list: Effect.succeed([]),
    },
  } as unknown as SandboxDesktop;
  const sessions: SandboxSession[] = [fakeSession({}, { handle: fakeHandle({ id: "sandbox-computer", desktop }) })];
  const resolveSession = vi.fn(() => Effect.sync(() => sessions[0]!));
  const layer = Layer.mergeAll(
    sandboxesWithSession(Effect.suspend(resolveSession)),
    ComputerUse.layer,
    Layer.succeed(CuaGateway, CuaGateway.of({ client: clients })),
  );
  const build = makeCuaComputerTool(
    { provider: "daytona", cacheKey: "computer", sandboxId: "sandbox-computer", workDir: "/home/daytona" },
    computerOptions,
  ).pipe(Effect.provide(layer));
  const executor = (computer: Effect.Success<typeof build>) =>
    (input: Parameters<NonNullable<typeof computer.execute>>[0]) =>
      Promise.resolve(computer.execute!(input, options) as PromiseLike<ToolOutput>);
  const execute = executor(await Effect.runPromise(build));
  return { build, executor, execute, command, ensureReady, clients, getStatus, desktopState, resolveSession, sessions, desktop, stopRecording };
}

describe("CUA computer execution", () => {
  it("reuses one CUA client and captures atomic desktop state", async () => {
    const { execute, command, clients } = await setup();
    const first = await execute({ type: "screenshot" });
    const second = await execute({ type: "screenshot" });

    expect(clients).toHaveBeenCalledOnce();
    expect(command.mock.calls.filter(([name]) => name === "get_desktop_state")).toHaveLength(2);
    expect(command).not.toHaveBeenCalledWith("screenshot", expect.anything());
    expect(observationId(first)).not.toBe(observationId(second));
    expect(metadata(second)).toMatchObject({ screenshot: { captureKind: "desktop_state" } });
  });

  it("keeps the latest observation when the provider wrapper is refreshed", async () => {
    const { execute, command, clients, sessions, desktop } = await setup();
    const shot = await execute({ type: "screenshot" });
    sessions[0] = fakeSession({}, { handle: fakeHandle({ id: "sandbox-computer", desktop, runtime: {} }) });
    await execute({ type: "click", observationId: observationId(shot), x: 10, y: 20 });

    expect(clients).toHaveBeenCalledOnce();
    expect(command).toHaveBeenCalledWith("left_click", { x: 10, y: 20 });
  });

  it("rejects stale coordinates and translates cropped coordinates back to the screen", async () => {
    const { execute, command } = await setup();
    const cropped = await execute({ type: "screenshot", region: { x: 10, y: 20, width: 40, height: 30 } });

    await expect(execute({ type: "click", observationId: "obs-0-stale000000", x: 5, y: 6 })).rejects.toThrow("Stale CUA observation");
    await execute({ type: "click", observationId: observationId(cropped), x: 5, y: 6 });

    expect(command).toHaveBeenCalledWith("left_click", { x: 15, y: 26 });
  });

  it("preserves every drag point and scales screenshot coordinates", async () => {
    const { execute, command, desktopState } = await setup();
    command.mockImplementation(async (name: string) => {
      if (name === "get_desktop_state") return desktopState({ width: 200, height: 160 });
      return { success: true, effect: "confirmed" };
    });
    const shot = await execute({ type: "screenshot" });
    await execute({
      type: "drag",
      observationId: observationId(shot),
      path: [{ x: 1, y: 2 }, { x: 10, y: 20 }, { x: 30, y: 40 }],
      durationMs: 900,
    });

    expect(command).toHaveBeenCalledWith("drag", { path: [[2, 4], [20, 40], [60, 80]], button: "left", duration: 0.9 });
  });

  it("captures exactly one CUA frame after an action", async () => {
    const { execute, command } = await setup();
    const shot = await execute({ type: "screenshot" });
    command.mockClear();
    const result = await execute({ type: "click", observationId: observationId(shot), x: 10, y: 10 });

    expect(command.mock.calls.filter(([name]) => name === "get_desktop_state")).toHaveLength(1);
    expect(command).not.toHaveBeenCalledWith("get_cursor_position");
    expect(metadata(result)).toMatchObject({ screenshot: { captureKind: "desktop_state" } });
  });

  it("uses CUA window, clipboard, and single-request text commands", async () => {
    const { execute, command, desktopState } = await setup();
    command.mockImplementation(async (name: string) => {
      if (name === "get_desktop_state") return desktopState();
      if (name === "get_application_windows") return { success: true, windows: [7] };
      if (name === "get_window_name") return { success: true, name: "Chrome" };
      if (name === "get_window_size") return { success: true, width: 60, height: 50 };
      if (name === "get_window_position") return { success: true, x: 10, y: 20 };
      if (name === "copy_to_clipboard") return { success: true, content: "copied" };
      return { success: true, effect: "confirmed" };
    });

    expect(metadata(await execute({ type: "windows", app: "Chrome" }))).toMatchObject({ windows: [{ id: 7, name: "Chrome" }] });
    expect(metadata(await execute({ type: "screenshot", windowId: 7 }))).toMatchObject({
      screenshot: { origin: { x: 10, y: 20 }, width: 60, height: 50 },
    });
    expect(metadata(await execute({ type: "clipboard_read" }))).toMatchObject({ clipboard: "copied" });
    await execute({ type: "clipboard_write", text: "replacement" });
    expect(command).toHaveBeenCalledWith("set_clipboard", { text: "replacement" });
    await execute({ type: "type", text: "hello" });
    expect(command.mock.calls.filter(([name]) => name === "type_text")).toEqual([["type_text", { text: "hello" }]]);
  });

  it("returns per-action CUA trajectory diagnostics", async () => {
    const { execute, command, desktopState } = await setup();
    const shot = await execute({ type: "screenshot" });
    command.mockImplementation(async (name: string) => {
      if (name === "get_desktop_state") return desktopState();
      if (name === "left_click") return { success: true, effect: "confirmed", transport_retries: 1 };
      return { success: true };
    });
    const result = await execute({ type: "click", observationId: observationId(shot), x: 10, y: 10 });

    expect(metadata(result)).toMatchObject({
      trajectory: { status: "completed", effect: "confirmed", transportRetries: 1 },
      recentTrajectory: expect.arrayContaining([
        expect.objectContaining({ action: "screenshot(full)" }),
        expect.objectContaining({ action: "click(10,10,left)" }),
      ]),
    });
  });

  it("records a completed demo recording with the requested title", async () => {
    const { execute, stopRecording } = await setup({ recordingEnabled: true });
    const result = await execute({ type: "stop_recording", recordingId: "recording-1", title: "Checkout flow" });

    expect(stopRecording).toHaveBeenCalledWith("recording-1");
    expect(metadata(result)).toMatchObject({
      recording: { id: "recording-1", title: "Checkout flow", status: "completed", contentType: "video/mp4" },
    });
  });

  it("keeps recording permission checks outside the sandbox", async () => {
    const { execute, resolveSession } = await setup({ recordingEnabled: false });
    await expect(execute({ type: "start_recording", title: "Unapproved demo" })).rejects.toThrow("Demo recording is disabled for this thread");
    expect(resolveSession).not.toHaveBeenCalled();
  });

  it.effect("does not overlap a retry with an action that outlived its timeout", () => Effect.gen(function* () {
    let finishType: (() => void) | undefined;
    const { build, executor, command, getStatus } = yield* Effect.promise(() => setup());
    command.mockImplementation((name: string) => name === "type_text"
      ? new Promise((resolve) => {
          finishType = () => resolve({ success: true });
        })
      : Promise.resolve({ success: true }));
    // Built here, the tool runs its calls on this test's clock.
    const execute = executor(yield* build);
    getStatus.mockClear();

    const timedOut = yield* Effect.forkChild(Effect.promise(() => execute({ type: "type", text: "x" }).then(
      () => "completed",
      (error: Error) => error.message,
    )));
    yield* advance(120_000, 10_000);
    expect(yield* Fiber.join(timedOut)).toContain("Timed out running CUA computer action type");
    expect(getStatus).toHaveBeenCalledTimes(1);

    const retry = yield* Effect.forkChild(Effect.promise(() => execute({ type: "status" })));
    yield* advance(1_000);
    expect(getStatus).toHaveBeenCalledTimes(1);
    finishType?.();
    yield* flush;
    yield* Fiber.join(retry);
    expect(getStatus).toHaveBeenCalledTimes(2);
  }));
});
