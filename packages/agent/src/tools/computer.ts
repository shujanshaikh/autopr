import { tool } from "ai";
import { Cause, Clock, DateTime, Effect, Fiber, Option, Schema, Semaphore } from "effect";

import {
  COMPUTER_METADATA_PREFIX,
  DEMO_RECORDING_TYPE,
  type DemoRecordingMetadata,
} from "@autopr/shared/agent-contract";
import { TrimmedText } from "../internal/schema";
import {
  click,
  type DesktopRecording,
  displaySize,
  drag,
  focusWindow,
  getRecording,
  listRecordings,
  listWindows,
  MAX_TYPED_TEXT_LENGTH,
  maximizeWindow,
  moveMouse,
  openUrl,
  pressKeys,
  readClipboard,
  scroll,
  startRecording,
  stopRecording,
  typeText,
  waitForDesktop,
  writeClipboard,
} from "../sandbox/desktop";
import { compactDiagnostic, errorMessage, SandboxTimeout } from "../sandbox/errors";
import type { SandboxSession, SandboxSessionOptions } from "../sandbox/handle";
import { Sandboxes } from "../sandbox/sandboxes";
import {
  ComputerActionError,
  captureObservation,
  observationPointToScreen,
  type DesktopObservation,
  type ScreenshotRequest,
} from "./computer-observation";

export const COMPUTER_ACTION_TIMEOUT_MS = 120_000;
const MAX_RECORDINGS_RETURNED = 25;
const MAX_TRAJECTORY_RETURNED = 10;
const MAX_TRAJECTORY_EVENTS = 100;
const COMPUTER_START_TIMEOUT_MS = 2 * 60_000;
const DESKTOP_READY_CACHE_MS = 60_000;

const MouseButton = Schema.Literals(["left", "right", "middle"]);
const Modifier = Schema.Literals(["ctrl", "alt", "meta", "cmd", "shift"]);
const ScreenCoordinate = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100_000 })).annotate({
  description: "Pixel coordinate from the observation named by observationId.",
});
const ScreenPoint = Schema.Struct({ x: ScreenCoordinate, y: ScreenCoordinate });
const ObservationId = Schema.String.check(Schema.isBetweenLength(8, 128)).annotate({
  description: "Exact observation ID from the latest returned screenshot.",
});
const ScrollDirection = Schema.Literals(["up", "down", "left", "right"]);
const WindowId = Schema.Union([Schema.String.check(Schema.isBetweenLength(1, 256)), Schema.Int]);
const BrowserUrl = Schema.String.check(
  Schema.isBetweenLength(1, 4_096),
  Schema.makeFilter((value: string) => {
    const protocol = URL.canParse(value) ? new URL(value).protocol : undefined;
    return protocol === "http:" || protocol === "https:" || "URL must be an absolute http:// or https:// URL.";
  }),
);
const ScreenshotRegion = Schema.Struct({
  x: ScreenCoordinate,
  y: ScreenCoordinate,
  width: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 })),
});
const RecordingTitle = TrimmedText(3, 120);
const RecordingId = Schema.String.check(Schema.isBetweenLength(1, 256));
const Pointer = { observationId: ObservationId, x: ScreenCoordinate, y: ScreenCoordinate };

export const ComputerAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("start") }),
  Schema.Struct({ type: Schema.Literal("status") }),
  Schema.Struct({ type: Schema.Literal("display") }),
  Schema.Struct({ type: Schema.Literal("windows"), app: Schema.optionalKey(TrimmedText(1, 256)) }),
  Schema.Struct({ type: Schema.Literal("focus_window"), windowId: WindowId }),
  Schema.Struct({ type: Schema.Literal("maximize_window"), windowId: WindowId }),
  Schema.Struct({ type: Schema.Literal("open_url"), url: BrowserUrl }),
  Schema.Struct({
    type: Schema.Literal("screenshot"),
    format: Schema.optionalKey(Schema.Literals(["jpeg", "png"])),
    quality: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 95 }))),
    region: Schema.optionalKey(ScreenshotRegion.annotate({ description: "Crop in full desktop screenshot coordinates." })),
    windowId: Schema.optionalKey(WindowId.annotate({ description: "Crop to this window and keep that zoom for later actions." })),
  }),
  Schema.Struct({ type: Schema.Literal("wait"), ms: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 10_000 }))) }),
  Schema.Struct({ type: Schema.Literal("move"), ...Pointer }),
  Schema.Struct({ type: Schema.Literal("click"), ...Pointer, button: Schema.optionalKey(MouseButton) }),
  Schema.Struct({ type: Schema.Literal("double_click"), ...Pointer, button: Schema.optionalKey(MouseButton) }),
  Schema.Struct({
    type: Schema.Literal("drag"),
    observationId: ObservationId,
    path: Schema.Array(ScreenPoint).check(Schema.isBetweenLength(2, 200)),
    button: Schema.optionalKey(MouseButton),
    durationMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 }))),
  }),
  Schema.Struct({
    type: Schema.Literal("scroll"),
    ...Pointer,
    direction: ScrollDirection,
    amount: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  }),
  Schema.Struct({ type: Schema.Literal("type"), text: Schema.String.check(Schema.isBetweenLength(1, MAX_TYPED_TEXT_LENGTH)) }),
  Schema.Struct({
    type: Schema.Literal("keypress"),
    key: Schema.String.check(Schema.isBetweenLength(1, 128)),
    modifiers: Schema.optionalKey(Schema.Array(Modifier).check(Schema.isMaxLength(8))),
  }),
  Schema.Struct({ type: Schema.Literal("hotkey"), keys: Schema.String.check(Schema.isBetweenLength(1, 256)) }),
  Schema.Struct({ type: Schema.Literal("clipboard_read") }),
  Schema.Struct({ type: Schema.Literal("clipboard_write"), text: Schema.String.check(Schema.isMaxLength(256 * 1024)) }),
  Schema.Struct({ type: Schema.Literal("start_recording"), title: RecordingTitle }),
  Schema.Struct({ type: Schema.Literal("stop_recording"), recordingId: RecordingId, title: RecordingTitle }),
  Schema.Struct({ type: Schema.Literal("get_recording"), recordingId: RecordingId }),
  Schema.Struct({ type: Schema.Literal("list_recordings") }),
]);
export type ComputerAction = typeof ComputerAction.Type;

export const computerInputSchema = Schema.toStandardSchemaV1(Schema.toStandardJSONSchemaV1(ComputerAction));

export interface ComputerToolOptions {
  recordingEnabled?: boolean;
}

export type ComputerTrajectoryEvent = {
  id: string;
  action: string;
  startedAt: string;
  durationMs: number;
  status: "completed" | "failed";
  inputObservationId?: string;
  outputObservationId?: string;
  screenshotHash?: string;
  error?: string;
};

type ComputerState = {
  readonly queue: Semaphore.Semaphore;
  readyUntil: number;
  lastObservation?: DesktopObservation;
  observationRequest?: ScreenshotRequest;
  observationSequence: number;
  trajectorySequence: number;
  trajectory: ComputerTrajectoryEvent[];
};

const decodeString = Schema.decodeUnknownOption(Schema.String);

function cleanRecordingTitle(value: unknown): string | undefined {
  const title = Option.getOrUndefined(decodeString(value))?.replace(/\s+/g, " ").trim();
  return title ? title : undefined;
}

function compactRecording(recording: DesktopRecording, titleHint?: string): DemoRecordingMetadata {
  return {
    type: DEMO_RECORDING_TYPE,
    id: recording.id,
    title: cleanRecordingTitle(recording.title) ?? cleanRecordingTitle(titleHint) ?? "Demo Walkthrough",
    fileName: recording.fileName,
    filePath: recording.filePath,
    status: recording.status,
    startTime: recording.startTime,
    endTime: recording.endTime,
    durationSeconds: recording.durationSeconds,
    sizeBytes: recording.sizeBytes,
    contentType: "video/mp4",
  };
}

function recordingSummary(recording: DemoRecordingMetadata) {
  const parts = [`Recording "${recording.title}"`];
  if (recording.status) parts.push(recording.status);
  if (typeof recording.durationSeconds === "number") parts.push(`${recording.durationSeconds.toFixed(1)}s`);
  return parts.join(" - ");
}

type ScreenshotMetadata = Omit<DesktopObservation, "data"> & {
  payloadLength?: number;
  payloadStripped?: boolean;
};

type ComputerOutputDetails = {
  action: string;
  display?: { x?: number; y?: number; width?: number; height?: number };
  status?: string;
  windows?: unknown;
  clipboard?: string;
  screenshot?: DesktopObservation | ScreenshotMetadata;
  recording?: DemoRecordingMetadata;
  recordings?: DemoRecordingMetadata[];
  recordingsTruncated?: boolean;
  trajectory?: ComputerTrajectoryEvent;
  recentTrajectory?: ComputerTrajectoryEvent[];
};

type ActionResult = Partial<ComputerOutputDetails>;

function coordinatePoints(action: ComputerAction): ReadonlyArray<{ x: number; y: number }> {
  switch (action.type) {
    case "move":
    case "click":
    case "double_click":
    case "scroll":
      return [{ x: action.x, y: action.y }];
    case "drag":
      return action.path;
    default:
      return [];
  }
}

function observationIdForAction(action: ComputerAction): string | undefined {
  return "observationId" in action ? action.observationId : undefined;
}

const requireCurrentObservation = Effect.fnUntraced(function* (action: ComputerAction, state: ComputerState) {
  const points = coordinatePoints(action);
  if (points.length === 0) return undefined;
  const current = state.lastObservation;
  if (!current) return yield* new ComputerActionError({ message: "Capture a screenshot before using image coordinates." });
  const requestedId = observationIdForAction(action);
  if (requestedId !== current.id) {
    return yield* new ComputerActionError({
      message: `Stale observation ${requestedId ?? "missing"}. `
        + `The latest observation is ${current.id}; inspect it and retry with that exact observationId.`,
    });
  }
  yield* Effect.forEach(points, (point) => observationPointToScreen(current, point), { discard: true });
  return current;
});

function requiresDesktop(action: ComputerAction) {
  return !["status", "stop_recording", "get_recording", "list_recordings"].includes(action.type);
}

function shouldCaptureAfter(action: ComputerAction) {
  return [
    "start",
    "focus_window",
    "maximize_window",
    "open_url",
    "screenshot",
    "wait",
    "move",
    "click",
    "double_click",
    "drag",
    "scroll",
    "type",
    "keypress",
    "hotkey",
  ].includes(action.type);
}

function summarizeAction(action: ComputerAction) {
  switch (action.type) {
    case "start":
    case "status":
    case "display":
    case "clipboard_read":
    case "list_recordings":
      return action.type;
    case "windows":
      return action.app ? `windows(${action.app})` : "windows(all)";
    case "focus_window":
    case "maximize_window":
      return `${action.type}(${action.windowId})`;
    case "open_url":
      return `open_url(${action.url})`;
    case "screenshot":
      return action.windowId !== undefined
        ? `screenshot(window=${action.windowId})`
        : action.region
          ? `screenshot(region=${action.region.x},${action.region.y},${action.region.width},${action.region.height})`
          : "screenshot(full)";
    case "wait":
      return `wait(${action.ms ?? 1000}ms)`;
    case "move":
      return `move(${action.x},${action.y})`;
    case "click":
      return `click(${action.x},${action.y},${action.button ?? "left"})`;
    case "double_click":
      return `double_click(${action.x},${action.y},${action.button ?? "left"})`;
    case "drag":
      return `drag(${action.path.length} points,${action.button ?? "left"})`;
    case "scroll":
      return `scroll(${action.x},${action.y},${action.direction},${action.amount ?? 3})`;
    case "type":
    case "clipboard_write":
      return `${action.type}(${action.text.length} chars)`;
    case "keypress":
      return `keypress(${[...(action.modifiers ?? []), action.key].join("+")})`;
    case "hotkey":
      return `hotkey(${action.keys})`;
    case "start_recording":
      return `start_recording(${action.title})`;
    case "stop_recording":
      return `stop_recording(${action.recordingId}, ${action.title})`;
    case "get_recording":
      return `get_recording(${action.recordingId})`;
  }
}

const runOneAction = Effect.fnUntraced(function* (
  action: ComputerAction,
  session: SandboxSession,
  observation: DesktopObservation | undefined,
) {
  const point = (target: { x: number; y: number }) => observationPointToScreen(observation!, target);
  const done = {} satisfies ActionResult;
  switch (action.type) {
    case "start":
      return { status: "active" } satisfies ActionResult;
    case "status":
      return yield* displaySize(session).pipe(
        Effect.map((display): ActionResult => ({ status: "active", display })),
        Effect.catch((error) => Effect.succeed<ActionResult>({ status: `unavailable: ${compactDiagnostic(error.message)}` })),
      );
    case "display":
      return { display: yield* displaySize(session) } satisfies ActionResult;
    case "windows": {
      const app = action.app?.toLowerCase();
      const windows = (yield* listWindows(session)).filter((window) =>
        !app || window.className.toLowerCase().includes(app) || window.title.toLowerCase().includes(app));
      return { windows } satisfies ActionResult;
    }
    case "focus_window":
      yield* focusWindow(session, action.windowId);
      return done;
    case "maximize_window":
      yield* maximizeWindow(session, action.windowId);
      return done;
    case "open_url":
      yield* openUrl(session, action.url);
      return done;
    case "screenshot":
      if (action.region && action.windowId !== undefined) {
        return yield* new ComputerActionError({ message: "Choose either screenshot.region or screenshot.windowId, not both." });
      }
      return done;
    case "wait":
      yield* Effect.sleep(action.ms ?? 1000);
      return done;
    case "move":
      yield* moveMouse(session, yield* point(action));
      return done;
    case "click":
      yield* click(session, yield* point(action), { button: action.button });
      return done;
    case "double_click":
      yield* click(session, yield* point(action), { button: action.button, count: 2 });
      return done;
    case "drag":
      yield* drag(session, yield* Effect.forEach(action.path, point), { button: action.button, durationMs: action.durationMs });
      return done;
    case "scroll":
      yield* scroll(session, yield* point(action), action.direction, action.amount ?? 3);
      return done;
    case "type":
      yield* typeText(session, action.text);
      return done;
    case "keypress":
      yield* pressKeys(session, [...(action.modifiers ?? []), action.key]);
      return done;
    case "hotkey": {
      const keys = action.keys.split("+").map((key) => key.trim()).filter(Boolean);
      if (keys.length === 0) return yield* new ComputerActionError({ message: "A hotkey needs at least one key." });
      yield* pressKeys(session, keys);
      return done;
    }
    case "clipboard_read":
      return { clipboard: yield* readClipboard(session) } satisfies ActionResult;
    case "clipboard_write":
      yield* writeClipboard(session, action.text);
      return done;
    case "start_recording": {
      const recording = compactRecording(yield* startRecording(session, action.title), action.title);
      return { recording, recordings: [recording] } satisfies ActionResult;
    }
    case "stop_recording": {
      const recording = compactRecording(yield* stopRecording(session, action.recordingId), action.title);
      return { recording, recordings: [recording] } satisfies ActionResult;
    }
    case "get_recording": {
      const recording = compactRecording(yield* getRecording(session, action.recordingId));
      return { recording, recordings: [recording] } satisfies ActionResult;
    }
    case "list_recordings": {
      const all = yield* listRecordings(session);
      return {
        recordings: all.slice(0, MAX_RECORDINGS_RETURNED).map((recording) => compactRecording(recording)),
        recordingsTruncated: all.length > MAX_RECORDINGS_RETURNED,
      } satisfies ActionResult;
    }
  }
});

function screenshotRequest(action: ComputerAction, state: ComputerState): ScreenshotRequest {
  if (action.type !== "screenshot") return state.observationRequest ?? {};
  return { format: action.format, quality: action.quality, region: action.region, windowId: action.windowId };
}

function captureDelayMs(action: ComputerAction) {
  if (action.type === "open_url") return 500;
  if (["screenshot", "wait", "start"].includes(action.type)) return 0;
  return 100;
}

function compactDetailsForMetadata(details: ComputerOutputDetails): ComputerOutputDetails {
  if (!details.screenshot || !("data" in details.screenshot)) return details;
  const { data, ...screenshot } = details.screenshot;
  return { ...details, screenshot: { ...screenshot, payloadStripped: true, payloadLength: data.length } };
}

function computerContentOutput(content: string, details: ComputerOutputDetails) {
  const value: Array<
    | { type: "text"; text: string }
    | { type: "image-data"; data: string; mediaType: string }
  > = [
    { type: "text", text: content },
    { type: "text", text: `${COMPUTER_METADATA_PREFIX}${JSON.stringify(compactDetailsForMetadata(details))}` },
  ];
  if (details.screenshot && "data" in details.screenshot) {
    const image = { type: "image-data", mediaType: details.screenshot.mimeType } as {
      type: "image-data";
      data: string;
      mediaType: string;
    };
    Object.defineProperty(image, "data", {
      configurable: false,
      enumerable: false,
      value: details.screenshot.data,
      writable: false,
    });
    value.push(image);
  }
  return { type: "content" as const, value };
}

function recordTrajectory(state: ComputerState, event: Omit<ComputerTrajectoryEvent, "id">): ComputerTrajectoryEvent {
  state.trajectorySequence += 1;
  const stored = { ...event, id: `computer-${state.trajectorySequence}` };
  state.trajectory.push(stored);
  if (state.trajectory.length > MAX_TRAJECTORY_EVENTS) {
    state.trajectory.splice(0, state.trajectory.length - MAX_TRAJECTORY_EVENTS);
  }
  return stored;
}

function outputSummary(summary: string, details: ComputerOutputDetails) {
  return [
    `Action: ${summary}`,
    details.screenshot
      ? `Observation: ${details.screenshot.id}, ${details.screenshot.width}x${details.screenshot.height}, `
        + `captured in ${details.screenshot.captureDurationMs}ms`
      : undefined,
    details.screenshot?.origin.x || details.screenshot?.origin.y
      ? `Observation origin: (${details.screenshot.origin.x}, ${details.screenshot.origin.y})`
      : undefined,
    details.recording ? recordingSummary(details.recording) : undefined,
    details.recordings && !details.recording
      ? `Found ${details.recordings.length} recording${details.recordings.length === 1 ? "" : "s"}`
      : undefined,
    details.status ? `Status: ${details.status}` : undefined,
  ].filter(Boolean).join("\n");
}

export const makeComputerTool = Effect.fn("makeComputerTool")(function* (
  sandboxOptions: SandboxSessionOptions & { sandboxId: string },
  computerOptions: ComputerToolOptions = {},
) {
  const sandboxes = yield* Sandboxes;
  const services = yield* Effect.context<never>();
  const state: ComputerState = {
    queue: yield* Semaphore.make(1),
    readyUntil: 0,
    observationSequence: 0,
    trajectorySequence: 0,
    trajectory: [],
  };

  const queued = <A, E, R>(
    body: (bounded: <X, Y>(operation: Effect.Effect<X, Y>, message: string, timeoutMs?: number) => Effect.Effect<X, Y | SandboxTimeout>) => Effect.Effect<A, E, R>,
  ) => Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    yield* restore(state.queue.take(1));
    const started: Array<Fiber.Fiber<unknown, unknown>> = [];
    const bounded = <X, Y>(operation: Effect.Effect<X, Y>, message: string, timeoutMs = COMPUTER_ACTION_TIMEOUT_MS) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkDetach(operation);
        started.push(fiber);
        return yield* Fiber.join(fiber).pipe(Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () => Effect.fail(new SandboxTimeout({ message })),
        }));
      });
    return yield* restore(body(bounded)).pipe(Effect.ensuring(
      Fiber.awaitAll(started).pipe(Effect.andThen(state.queue.release(1)), Effect.forkDetach),
    ));
  }));

  const runAction = Effect.fnUntraced(function* (action: ComputerAction, session: SandboxSession) {
    const summary = summarizeAction(action);
    const details: ComputerOutputDetails = { action: summary };
    const startedAt = yield* Clock.currentTimeMillis;
    const startedAtIso = DateTime.formatIso(DateTime.makeUnsafe(startedAt));
    const inputObservationId = observationIdForAction(action);

    yield* queued((bounded) => Effect.gen(function* () {
      if (requiresDesktop(action) && startedAt >= state.readyUntil) {
        yield* bounded(waitForDesktop(session), "Timed out waiting for the sandbox desktop.", COMPUTER_START_TIMEOUT_MS);
        state.readyUntil = (yield* Clock.currentTimeMillis) + DESKTOP_READY_CACHE_MS;
      }

      const observation = yield* requireCurrentObservation(action, state);
      const partial = yield* bounded(runOneAction(action, session, observation), `Timed out running computer action ${action.type}.`);
      Object.assign(details, partial);
      let outputObservation: DesktopObservation | undefined;

      if (shouldCaptureAfter(action)) {
        const request = screenshotRequest(action, state);
        state.observationRequest = request;
        state.observationSequence += 1;
        const capture = captureObservation(session, request, { sequence: state.observationSequence });
        const delayMs = captureDelayMs(action);
        const captured = yield* bounded(
          delayMs > 0 ? Effect.sleep(delayMs).pipe(Effect.andThen(capture)) : capture,
          "Timed out capturing the desktop observation.",
        );
        state.lastObservation = captured;
        outputObservation = captured;
        details.screenshot = captured;
        details.display = { x: captured.origin.x, y: captured.origin.y, width: captured.width, height: captured.height };
      }

      const finishedAt = yield* Clock.currentTimeMillis;
      details.trajectory = recordTrajectory(state, {
        action: summary,
        startedAt: startedAtIso,
        durationMs: finishedAt - startedAt,
        status: "completed",
        inputObservationId,
        outputObservationId: outputObservation?.id,
        screenshotHash: outputObservation?.hash,
      });
    }).pipe(Effect.onError((cause) => Effect.gen(function* () {
      state.readyUntil = 0;
      const failedAt = yield* Clock.currentTimeMillis;
      recordTrajectory(state, {
        action: summary,
        startedAt: startedAtIso,
        durationMs: failedAt - startedAt,
        status: "failed",
        inputObservationId,
        error: compactDiagnostic(errorMessage(Cause.squash(cause))),
      });
    }))));

    details.recentTrajectory = state.trajectory.slice(-MAX_TRAJECTORY_RETURNED);
    return computerContentOutput(outputSummary(summary, details), details);
  });

  const execute = Effect.fn("computer.execute")(function* (action: ComputerAction) {
    if (computerOptions.recordingEnabled !== true && action.type === "start_recording") {
      return yield* new ComputerActionError({
        message: "Demo recording is disabled for this thread. Enable demo mode before starting a screen recording.",
      });
    }
    return yield* runAction(action, yield* sandboxes.session(sandboxOptions));
  });

  const recordingDescription = computerOptions.recordingEnabled === true
    ? "Sandbox recording actions are enabled."
    : "Starting a screen recording is disabled for this thread.";
  return tool<ComputerAction, ReturnType<typeof computerContentOutput>, Record<string, never>>({
    title: "computer",
    description: `Operate the selected sandbox's Linux desktop. ${recordingDescription} `
      + "Use one action per call and use open_url directly for browser navigation. Capture a screenshot before "
      + "coordinate actions, then pass its exact observationId with every "
      + "coordinate action. Screenshot crops and window zooms persist, and all coordinates stay relative to the "
      + "latest returned image. Every visible action returns one fresh observation. To enter more than "
      + `${MAX_TYPED_TEXT_LENGTH.toLocaleString("en-US")} characters, clipboard_write the text and paste it.`,
    inputSchema: computerInputSchema,
    toModelOutput: ({ output }) => output,
    execute: (action, { abortSignal }) => Effect.runPromiseWith(services)(execute(action), { signal: abortSignal }),
  });
});
