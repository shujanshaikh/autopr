import { describe, expect, it } from "@effect/vitest";
import type { ToolExecutionOptions } from "ai";
import { Effect, Fiber, Layer } from "effect";
import sharp from "sharp";
import { vi } from "vite-plus/test";

import { COMPUTER_METADATA_PREFIX } from "@autopr/shared/agent-contract";
import type { SandboxSession } from "../sandbox/handle";
import { advance, fakeHandle, fakeSession, flush, sandboxesWithSession } from "../test/sandboxes";
import { computerInputSchema, makeComputerTool, type ComputerToolOptions } from "./computer";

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

describe("computer tool input", () => {
  it("exposes one strict action instead of legacy batches", () => {
    expect(accepts({ type: "screenshot" })).toBe(true);
    expect(accepts({ actions: [{ type: "screenshot" }] })).toBe(false);
    expect(accepts({ type: "click", observationId: "obs-1-abcdef123456", x: 10, y: 20 })).toBe(true);
    expect(accepts({ type: "click", x: 10, y: 20 })).toBe(false);
  });

  it("accepts crops, window zoom, full drag paths, and clipboard actions", () => {
    expect(accepts({ type: "screenshot", region: { x: 10, y: 20, width: 300, height: 200 } })).toBe(true);
    expect(accepts({ type: "screenshot", windowId: 42 })).toBe(true);
    expect(accepts({
      type: "drag",
      observationId: "obs-1-abcdef123456",
      path: [{ x: 10, y: 20 }, { x: 20, y: 35 }, { x: 40, y: 50 }],
    })).toBe(true);
    expect(accepts({ type: "clipboard_write", text: "hello" })).toBe(true);
    expect(accepts({ type: "type", text: "x".repeat(10_000) })).toBe(true);
    expect(accepts({ type: "type", text: "x".repeat(10_001) })).toBe(false);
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

type RunResult = { exitCode: number; stdout: string; stderr: string; output: string; timedOut: boolean };
const ok = (stdout = ""): RunResult => ({ exitCode: 0, stdout, stderr: "", output: stdout, timedOut: false });

async function setup(computerOptions: ComputerToolOptions = {}) {
  const image = (await sharp({ create: { width: 100, height: 80, channels: 3, background: "#111111" } }).png().toBuffer())
    .toString("base64");
  const files = new Map<string, string>();
  const desktop = vi.fn(async (command: string): Promise<RunResult> => {
    const metadata = command.match(/export AUTOPR_RECORDING_METADATA='([^']*)'/)?.[1];
    const metadataPath = command.match(/> '([^']+\.json)'/)?.[1];
    if (metadata && metadataPath) files.set(metadataPath, metadata);
    if (command.includes("scrot")) return ok(`100 80\n20 30\n${image}`);
    if (command.includes("xdotool getdisplaygeometry")) return ok("100 80\n");
    if (command.includes("wmctrl -lGx")) {
      return ok([
        "0x00200002 -1 0    0    1920 40   ascii.panel box ascii panel",
        "0x01600003  0 10   20   60   50   chromium.Chromium box Example - Chromium",
      ].join("\n"));
    }
    if (command.includes("xclip -selection clipboard -o")) return ok("copied");
    return ok();
  });
  const sdk = {
    run: (command: string) => desktop(command),
    files: {
      read: vi.fn(async (path: string) => files.get(path) ?? ""),
      write: vi.fn(async (path: string, contents: string) => void files.set(path, contents)),
      list: vi.fn(async () => []),
    },
  };
  const sessions: SandboxSession[] = [fakeSession(sdk as never, { handle: fakeHandle({ id: "sandbox-computer" }) })];
  const resolveSession = vi.fn(() => Effect.sync(() => sessions[0]!));
  const build = makeComputerTool(
    { cacheKey: "computer", sandboxId: "sandbox-computer", workDir: "/home/user/repo" },
    computerOptions,
  ).pipe(Effect.provide(Layer.mergeAll(sandboxesWithSession(Effect.suspend(resolveSession)))));
  const executor = (computer: Effect.Success<typeof build>) =>
    (input: Parameters<NonNullable<typeof computer.execute>>[0]) =>
      Promise.resolve(computer.execute!(input, options) as PromiseLike<ToolOutput>);
  const execute = executor(await Effect.runPromise(build));
  const commands = () => desktop.mock.calls.map(([command]) => command);
  return { build, executor, execute, desktop, commands, files, resolveSession };
}

describe("computer execution", () => {
  it("checks the desktop once and returns a screenshot the model can see", async () => {
    const { execute, commands } = await setup();
    const first = await execute({ type: "screenshot" });
    const second = await execute({ type: "screenshot" });

    expect(observationId(first)).toMatch(/^obs-1-/);
    expect(observationId(second)).toMatch(/^obs-2-/);
    expect(commands().filter((command) => !command.includes("scrot") && command.includes("getdisplaygeometry"))).toHaveLength(1);
    expect(metadata(first)).toMatchObject({
      screenshot: { width: 100, height: 80, cursorPosition: { x: 20, y: 30 }, payloadStripped: true },
    });
    expect(first.value.some((entry) => entry.type === "image-data")).toBe(true);
  });

  it("rejects stale coordinates and translates cropped coordinates back to the screen", async () => {
    const { execute, commands } = await setup();
    const full = await execute({ type: "screenshot" });
    const crop = await execute({ type: "screenshot", region: { x: 10, y: 20, width: 40, height: 30 } });

    await expect(execute({ type: "click", observationId: observationId(full), x: 1, y: 1 })).rejects.toThrow("Stale observation");
    const clicked = await execute({ type: "click", observationId: observationId(crop), x: 5, y: 6, button: "right" });
    expect(commands()).toContainEqual(expect.stringContaining("xdotool mousemove --sync 15 26 click --repeat 1 --delay 80 3"));
    await expect(execute({ type: "click", observationId: observationId(clicked), x: 50, y: 1 })).rejects.toThrow("is outside observation");
  });

  it("keeps every drag point and maps keys to xdotool names", async () => {
    const { execute, commands } = await setup();
    const shot = await execute({ type: "screenshot" });
    await execute({
      type: "drag",
      observationId: observationId(shot),
      path: [{ x: 2, y: 4 }, { x: 20, y: 40 }, { x: 60, y: 70 }],
      durationMs: 900,
    });
    const drag = commands().find((command) => command.includes("mousedown"))!;
    expect(drag).toContain("xdotool mousemove --sync 2 4 mousedown 1");
    expect(drag).toContain("sleep 0.450; xdotool mousemove --sync 20 40");
    expect(drag).toContain("xdotool mouseup 1");

    await execute({ type: "keypress", key: "Enter", modifiers: ["ctrl", "cmd"] });
    await execute({ type: "hotkey", keys: "ctrl+shift+/" });
    expect(commands()).toContainEqual(expect.stringContaining("xdotool key --clearmodifiers ctrl+super+Return"));
    expect(commands()).toContainEqual(expect.stringContaining("xdotool key --clearmodifiers ctrl+shift+slash"));
    await expect(execute({ type: "keypress", key: "a;rm -rf /" })).rejects.toThrow("Unsupported key combination");
  });

  it("passes text through a file instead of the command line", async () => {
    const { execute, commands, files } = await setup();
    const large = "x".repeat(200 * 1024);
    await execute({ type: "type", text: "it's $HOME" });
    await execute({ type: "clipboard_write", text: large });

    expect([...files.values()]).toEqual(expect.arrayContaining(["it's $HOME", large]));
    expect(commands().some((command) => command.includes("it's") || command.includes(large))).toBe(false);
    expect(commands()).toContainEqual(expect.stringContaining(`xdotool type --clearmodifiers --delay 8 --file "$AUTOPR_TEXT_FILE"`));
    expect(commands()).toContainEqual(expect.stringContaining(`xclip -selection clipboard -i "$AUTOPR_TEXT_FILE"`));
    expect(metadata(await execute({ type: "clipboard_read" }))).toMatchObject({ clipboard: "copied" });
  });

  it("lists application windows and zooms a screenshot to one", async () => {
    const { execute } = await setup();
    expect(metadata(await execute({ type: "windows", app: "chromium" }))).toMatchObject({
      windows: [{ id: "0x01600003", title: "Example - Chromium", x: 10, y: 20, width: 60, height: 50 }],
    });
    expect(metadata(await execute({ type: "screenshot", windowId: "0x01600003" }))).toMatchObject({
      screenshot: { origin: { x: 10, y: 20 }, width: 60, height: 50 },
    });
  });

  it("records the trajectory of each action", async () => {
    const { execute } = await setup();
    const shot = await execute({ type: "screenshot" });
    const result = await execute({ type: "click", observationId: observationId(shot), x: 10, y: 10 });

    expect(metadata(result)).toMatchObject({
      trajectory: { status: "completed", inputObservationId: observationId(shot) },
      recentTrajectory: expect.arrayContaining([
        expect.objectContaining({ action: "screenshot(full)" }),
        expect.objectContaining({ action: "click(10,10,left)" }),
      ]),
    });
  });

  it("records a completed demo recording with the requested title", async () => {
    const { execute, desktop, commands } = await setup({ recordingEnabled: true });
    const started = metadata(await execute({ type: "start_recording", title: "Checkout flow" }));
    const recording = started.recording as { id: string; filePath: string };
    expect(commands()).toContainEqual(expect.stringContaining("ffmpeg -y -f x11grab"));

    desktop.mockImplementation(async (command: string) => ok(command.includes("stat -c %s") ? "4096\n" : ""));
    const stopped = await execute({ type: "stop_recording", recordingId: recording.id, title: "Checkout flow" });
    expect(metadata(stopped)).toMatchObject({
      recording: { id: recording.id, title: "Checkout flow", status: "completed", sizeBytes: 4096, contentType: "video/mp4" },
    });
    expect(recording.filePath).toBe(`/home/user/.autopr/recordings/${recording.id}.mp4`);
  });

  it("keeps recording permission checks outside the sandbox", async () => {
    const { execute, resolveSession } = await setup({ recordingEnabled: false });
    await expect(execute({ type: "start_recording", title: "Unapproved demo" })).rejects.toThrow("Demo recording is disabled for this thread");
    expect(resolveSession).not.toHaveBeenCalled();
  });

  it.effect("does not overlap a retry with an action that outlived its timeout", () => Effect.gen(function* () {
    let finishType: (() => void) | undefined;
    const { build, executor, desktop, commands } = yield* Effect.promise(() => setup());
    const execute = executor(yield* build);
    yield* Effect.promise(() => execute({ type: "status" }));
    desktop.mockImplementation((command: string) => command.includes("xdotool type")
      ? new Promise((resolve) => {
          finishType = () => resolve(ok());
        })
      : Promise.resolve(ok("100 80\n")));

    const timedOut = yield* Effect.forkChild(Effect.promise(() => execute({ type: "type", text: "x" }).then(
      () => "completed",
      (error: Error) => error.message,
    )));
    yield* advance(120_000, 10_000);
    expect(yield* Fiber.join(timedOut)).toContain("Timed out running computer action type");

    const before = commands().length;
    const retry = yield* Effect.forkChild(Effect.promise(() => execute({ type: "status" })));
    yield* advance(1_000);
    expect(commands()).toHaveLength(before);
    finishType?.();
    yield* flush;
    yield* Fiber.join(retry);
    expect(commands().length).toBeGreaterThan(before);
  }));
});
