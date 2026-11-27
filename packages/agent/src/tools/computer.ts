import { tool } from "ai";
import { Cause, Clock, DateTime, Effect, Fiber, Option, Schema, Semaphore } from "effect";

import {
  COMPUTER_METADATA_PREFIX,
  DEMO_RECORDING_TYPE,
  type DemoRecordingMetadata,
} from "@autopr/shared/agent-contract";
import { TrimmedText } from "../internal/schema";
import { ComputerUse } from "../sandbox/computer-use";
import { compactDiagnostic, errorMessage, SandboxTimeout } from "../sandbox/errors";
import type { SandboxDesktop, SandboxSessionOptions } from "../sandbox/handle";
import { Sandboxes } from "../sandbox/sandboxes";
import {
  ComputerActionError,
  captureCuaObservation,
  observationPointToScreen,
  type CuaObservation,
  type ScreenshotRequest,
} from "./computer-observation";
import {
  COMPUTER_ACTION_TIMEOUT_MS,
  CuaGateway,
  type CuaAgentCursorStatus,
  type CuaClient,
  type CuaCommandResponse,
} from "./cua-client";

const MAX_COMPUTER_METADATA_CHARS = 8_000;
const MAX_RECORDINGS_RETURNED = 25;
const MAX_TRAJECTORY_RETURNED = 10;
const MAX_TRAJECTORY_EVENTS = 100;
const COMPUTER_START_TIMEOUT_MS = 8 * 60_000;
const COMPUTER_DESKTOP_READY_CACHE_MS = 60_000;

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

/** One CUA action per call. */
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
    region: Schema.optionalKey(ScreenshotRegion.annotate({ description: "Crop in full CUA screenshot coordinates." })),
    windowId: Schema.optionalKey(WindowId.annotate({ description: "Crop to this CUA window and keep that zoom for later actions." })),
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
  Schema.Struct({ type: Schema.Literal("type"), text: Schema.String.check(Schema.isBetweenLength(1, 64 * 1024)) }),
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

/** The computer tool's AI SDK input schema: Standard Schema with a JSON Schema for the model. */
export const computerInputSchema = Schema.toStandardSchemaV1(Schema.toStandardJSONSchemaV1(ComputerAction));

export interface CuaComputerToolOptions {
  /** Allows starting new sandbox recordings. Keep disabled outside demo-enabled turns. */
  recordingEnabled?: boolean;
}

export type CuaTrajectoryEvent = {
  id: string;
  action: string;
  startedAt: string;
  durationMs: number;
  status: "completed" | "failed";
  inputObservationId?: string;
  outputObservationId?: string;
  screenshotHash?: string;
  effect?: string;
  transportRetries?: number;
  error?: string;
};

/**
 * One turn's desktop session. Actions take turns through `queue`, so only the
 * action holding it reads or writes the rest.
 */
type ComputerSession = {
  readonly key: string;
  readonly client: CuaClient;
  readonly queue: Semaphore.Semaphore;
  lastObservation?: CuaObservation;
  observationRequest?: ScreenshotRequest;
  observationSequence: number;
  trajectorySequence: number;
  trajectory: CuaTrajectoryEvent[];
};

const decodeField = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (value: unknown) => Option.getOrUndefined(Schema.decodeUnknownOption(schema)(value));
const optionalString = decodeField(Schema.String);
const optionalNumber = decodeField(Schema.Number);
const decodeRecord = decodeField(Schema.Record(Schema.String, Schema.Unknown));
const decodeWindowIds = decodeField(Schema.Struct({ windows: Schema.Array(Schema.Unknown) }));
const windowIdOf = decodeField(Schema.Union([Schema.String, Schema.Number]));

function compactMetadataValue(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  try {
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    if (!serialized || serialized.length <= MAX_COMPUTER_METADATA_CHARS) return value;
    return { truncated: true, preview: `${serialized.slice(0, MAX_COMPUTER_METADATA_CHARS)}...` };
  } catch {
    return { truncated: true, preview: String(value).slice(0, MAX_COMPUTER_METADATA_CHARS) };
  }
}

function cleanRecordingTitle(value: unknown): string | undefined {
  const title = optionalString(value)?.replace(/\s+/g, " ").trim();
  return title ? title : undefined;
}

function recordingTitleFromFileName(fileName: string | undefined): string | undefined {
  if (!fileName) return undefined;
  const baseName = fileName.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? "";
  const words = baseName.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!words || /^[a-f0-9]{8,}$/i.test(words.replace(/\s+/g, ""))) return undefined;
  return words.replace(/\b([a-z])/g, (letter) => letter.toUpperCase());
}

/** A provider's recording as the chat UI's demo recording metadata. */
function compactRecording(value: unknown, titleHint?: string): DemoRecordingMetadata {
  const recording = decodeRecord(value) ?? {};
  const fileName = optionalString(recording.fileName);
  return {
    type: DEMO_RECORDING_TYPE,
    id: optionalString(recording.id) ?? "",
    title: cleanRecordingTitle(recording.title)
      ?? cleanRecordingTitle(recording.label)
      ?? cleanRecordingTitle(recording.name)
      ?? cleanRecordingTitle(titleHint)
      ?? recordingTitleFromFileName(fileName)
      ?? "Demo Walkthrough",
    fileName,
    filePath: optionalString(recording.filePath),
    status: optionalString(recording.status),
    startTime: optionalString(recording.startTime),
    endTime: optionalString(recording.endTime),
    durationSeconds: optionalNumber(recording.durationSeconds),
    sizeBytes: optionalNumber(recording.sizeBytes),
    contentType: "video/mp4",
  };
}

function recordingSummary(recording: DemoRecordingMetadata) {
  const parts = [`Recording "${recording.title}"`];
  if (recording.status) parts.push(recording.status);
  if (typeof recording.durationSeconds === "number") parts.push(`${recording.durationSeconds.toFixed(1)}s`);
  return parts.join(" - ");
}

type ScreenshotMetadata = Omit<CuaObservation, "data"> & {
  data?: string;
  payloadLength?: number;
  payloadStripped?: boolean;
};

type ComputerOutputDetails = {
  action: string;
  display?: { x?: number; y?: number; width?: number; height?: number };
  status?: unknown;
  cursor?: CuaAgentCursorStatus;
  windows?: unknown;
  clipboard?: string;
  command?: Record<string, unknown>;
  screenshot?: CuaObservation | ScreenshotMetadata;
  recording?: DemoRecordingMetadata;
  recordings?: DemoRecordingMetadata[];
  recordingsTruncated?: boolean;
  trajectory?: CuaTrajectoryEvent;
  recentTrajectory?: CuaTrajectoryEvent[];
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

/** The latest observation, when `action` uses coordinates from it; refuses a stale one. */
const requireCurrentObservation = Effect.fnUntraced(function* (action: ComputerAction, session: ComputerSession) {
  const points = coordinatePoints(action);
  if (points.length === 0) return undefined;
  const current = session.lastObservation;
  if (!current) return yield* new ComputerActionError({ message: "Capture a CUA screenshot before using image coordinates." });
  const requestedId = observationIdForAction(action);
  if (requestedId !== current.id) {
    return yield* new ComputerActionError({
      message: `Stale CUA observation ${requestedId ?? "missing"}. `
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
      return action.app ? `windows(${action.app})` : "windows(active)";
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

function commandDetails(result: Record<string, unknown>): ActionResult {
  return { command: compactMetadataValue(result) as Record<string, unknown> };
}

const windowDetails = Effect.fnUntraced(function* (cua: CuaClient, windowId: string | number) {
  const [name, size, position] = yield* Effect.all([
    cua.command("get_window_name", { window_id: windowId }),
    cua.command("get_window_size", { window_id: windowId }),
    cua.command("get_window_position", { window_id: windowId }),
  ], { concurrency: "unbounded" });
  return { id: windowId, name: name.name, width: size.width, height: size.height, x: position.x, y: position.y };
});

const runOneAction = Effect.fnUntraced(function* (
  action: ComputerAction,
  desktop: SandboxDesktop,
  cua: CuaClient,
  observation: CuaObservation | undefined,
) {
  const point = (target: { x: number; y: number }) => observationPointToScreen(observation!, target);
  const command = (name: string, params?: Record<string, unknown>) =>
    Effect.map(cua.command(name, params), commandDetails);
  const desktopStatus = Effect.map(desktop.computerUse.status, (status) => ({ status }));
  switch (action.type) {
    case "start": {
      yield* cua.ensureReady;
      const server = yield* cua.inspect;
      return {
        status: compactMetadataValue({ status: "active", provider: "cua", server, daytonaDesktop: yield* desktopStatus }),
      } satisfies ActionResult;
    }
    case "status": {
      const server = yield* cua.inspect.pipe(
        Effect.catch((error) => Effect.succeed({ status: "unavailable", error: compactDiagnostic(error.message) })),
      );
      return {
        status: compactMetadataValue({
          status: server.status === "ok" ? "active" : "inactive",
          provider: "cua",
          server,
          daytonaDesktop: yield* desktopStatus,
        }),
      } satisfies ActionResult;
    }
    case "display": {
      const result = yield* cua.command("get_screen_size");
      const size = decodeRecord(result.size) ?? {};
      return { display: { width: optionalNumber(size.width), height: optionalNumber(size.height) } } satisfies ActionResult;
    }
    case "windows": {
      let ids: Array<string | number> = [];
      if (action.app) {
        const result = yield* cua.command("get_application_windows", { app: action.app });
        ids = (decodeWindowIds(result)?.windows ?? []).flatMap((id) => windowIdOf(id) ?? []);
      } else {
        const current = windowIdOf((yield* cua.command("get_current_window_id")).window_id);
        if (current !== undefined) ids = [current];
      }
      const windows = yield* Effect.forEach(ids, (id) =>
        windowDetails(cua, id).pipe(
          Effect.catch((error) => Effect.succeed({ id, error: compactDiagnostic(error.message) })),
        ), { concurrency: "unbounded" });
      return { windows } satisfies ActionResult;
    }
    case "focus_window":
      return yield* command("activate_window", { window_id: action.windowId });
    case "maximize_window":
      return yield* command("maximize_window", { window_id: action.windowId });
    case "open_url":
      return yield* command("open", { target: action.url });
    case "screenshot":
      if (action.region && action.windowId !== undefined) {
        return yield* new ComputerActionError({ message: "Choose either screenshot.region or screenshot.windowId, not both." });
      }
      return {} satisfies ActionResult;
    case "wait":
      yield* Effect.sleep(action.ms ?? 1000);
      return {} satisfies ActionResult;
    case "move":
      return yield* command("move_cursor", yield* point(action));
    case "click": {
      const target = yield* point(action);
      if (action.button === "middle") return yield* command("middle_click", target);
      return yield* command(action.button === "right" ? "right_click" : "left_click", target);
    }
    case "double_click": {
      const target = yield* point(action);
      if (action.button === "middle") {
        let result: CuaCommandResponse = { success: true };
        for (let index = 0; index < 2; index += 1) result = yield* cua.command("middle_click", target);
        return commandDetails(result);
      }
      if (action.button === "right") {
        yield* cua.command("right_click", target);
        return yield* command("right_click", target);
      }
      return yield* command("double_click", target);
    }
    case "drag": {
      const path = yield* Effect.forEach(action.path, (step) =>
        Effect.map(point(step), (mapped): [number, number] => [mapped.x, mapped.y]));
      return yield* command("drag", { path, button: action.button ?? "left", duration: (action.durationMs ?? 500) / 1000 });
    }
    case "scroll": {
      yield* cua.command("move_cursor", yield* point(action));
      return yield* command("scroll_direction", { direction: action.direction, clicks: action.amount ?? 3 });
    }
    case "type":
      return yield* command("type_text", { text: action.text });
    case "keypress": {
      const modifiers = action.modifiers?.map((modifier) => modifier === "cmd" ? "meta" : modifier);
      return modifiers?.length
        ? yield* command("hotkey", { keys: [...modifiers, action.key] })
        : yield* command("press_key", { key: action.key });
    }
    case "hotkey": {
      const keys = action.keys.split("+")
        .map((key) => key.trim().toLowerCase())
        .filter(Boolean)
        .map((key) => key === "cmd" ? "meta" : key);
      if (keys.length === 0) return yield* new ComputerActionError({ message: "CUA hotkey requires at least one key." });
      return yield* command("hotkey", { keys });
    }
    case "clipboard_read": {
      const result = yield* cua.command("copy_to_clipboard");
      return {
        ...commandDetails(result),
        clipboard: optionalString(result.content) ?? optionalString(result.text) ?? "",
      } satisfies ActionResult;
    }
    case "clipboard_write":
      return yield* command("set_clipboard", { text: action.text });
    case "start_recording": {
      const recording = compactRecording(yield* desktop.recordings.start(action.title), action.title);
      return { recording, recordings: [recording] } satisfies ActionResult;
    }
    case "stop_recording": {
      const recording = compactRecording(yield* desktop.recordings.stop(action.recordingId), action.title);
      return { recording, recordings: [recording] } satisfies ActionResult;
    }
    case "get_recording": {
      const recording = compactRecording(yield* desktop.recordings.get(action.recordingId));
      return { recording, recordings: [recording] } satisfies ActionResult;
    }
    case "list_recordings": {
      const all = yield* desktop.recordings.list;
      return {
        recordings: all.slice(0, MAX_RECORDINGS_RETURNED).map((recording) => compactRecording(recording)),
        recordingsTruncated: all.length > MAX_RECORDINGS_RETURNED,
      } satisfies ActionResult;
    }
  }
});

function screenshotRequest(action: ComputerAction, session: ComputerSession): ScreenshotRequest {
  if (action.type !== "screenshot") return session.observationRequest ?? {};
  return { format: action.format, quality: action.quality, region: action.region, windowId: action.windowId };
}

function captureDelayMs(action: ComputerAction) {
  if (action.type === "open_url") return 250;
  if (["screenshot", "wait", "start"].includes(action.type)) return 0;
  return 100;
}

function compactDetailsForMetadata(details: ComputerOutputDetails): ComputerOutputDetails {
  if (!details.screenshot?.data) return details;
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
  if (details.screenshot?.data) {
    const image = { type: "image-data", mediaType: details.screenshot.mimeType } as {
      type: "image-data";
      data: string;
      mediaType: string;
    };
    // Kept off JSON serialization so persisted tool parts never carry the screenshot payload.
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

function recordTrajectory(session: ComputerSession, event: Omit<CuaTrajectoryEvent, "id">): CuaTrajectoryEvent {
  session.trajectorySequence += 1;
  const stored = { ...event, id: `cua-${session.trajectorySequence}` };
  session.trajectory.push(stored);
  if (session.trajectory.length > MAX_TRAJECTORY_EVENTS) {
    session.trajectory.splice(0, session.trajectory.length - MAX_TRAJECTORY_EVENTS);
  }
  return stored;
}

function outputSummary(summary: string, details: ComputerOutputDetails) {
  const statusText = optionalString(decodeRecord(details.status)?.status)?.toLowerCase();
  return [
    `Action: ${summary}`,
    details.screenshot
      ? `Observation: ${details.screenshot.id}, ${details.screenshot.width}x${details.screenshot.height}, `
        + `captured in ${details.screenshot.captureDurationMs}ms`
      : undefined,
    details.screenshot?.captureKind === "desktop_state" ? "Capture: atomic CUA desktop state" : undefined,
    details.screenshot?.origin.x || details.screenshot?.origin.y
      ? `Observation origin: (${details.screenshot.origin.x}, ${details.screenshot.origin.y})`
      : undefined,
    details.recording ? recordingSummary(details.recording) : undefined,
    details.recordings && !details.recording
      ? `Found ${details.recordings.length} recording${details.recordings.length === 1 ? "" : "s"}`
      : undefined,
    typeof details.command?.effect === "string" ? `CUA action effect: ${details.command.effect}` : undefined,
    typeof details.command?.transport_retries === "number"
      ? `CUA transport retries: ${details.command.transport_retries}`
      : undefined,
    details.cursor?.enabled ? "Agent cursor: official CUA overlay" : undefined,
    statusText ? `Status: ${statusText}` : undefined,
  ].filter(Boolean).join("\n");
}

/**
 * The desktop tool for one sandbox. Actions run one at a time: an action that
 * outlives its timeout fails, and the next waits until its work settles.
 */
export const makeCuaComputerTool = Effect.fn("makeCuaComputerTool")(function* (
  sandboxOptions: SandboxSessionOptions & { sandboxId: string },
  computerOptions: CuaComputerToolOptions = {},
) {
  const sandboxes = yield* Sandboxes;
  const computerUse = yield* ComputerUse;
  const gateway = yield* CuaGateway;
  const services = yield* Effect.context<never>();
  const session: ComputerSession = {
    key: `computer:${crypto.randomUUID()}`,
    client: yield* gateway.client(sandboxOptions),
    queue: yield* Semaphore.make(1),
    observationSequence: 0,
    trajectorySequence: 0,
    trajectory: [],
  };

  /** Holds the queue for `body` and until every operation it started has settled. */
  const queued = <A, E, R>(
    body: (bounded: <X, Y>(operation: Effect.Effect<X, Y>, message: string, timeoutMs?: number) => Effect.Effect<X, Y | SandboxTimeout>) => Effect.Effect<A, E, R>,
  ) => Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    yield* restore(session.queue.take(1));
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
      Fiber.awaitAll(started).pipe(Effect.andThen(session.queue.release(1)), Effect.forkDetach),
    ));
  }));

  const runAction = Effect.fnUntraced(function* (action: ComputerAction, desktop: SandboxDesktop) {
    const summary = summarizeAction(action);
    const details: ComputerOutputDetails = { action: summary };
    const startedAt = yield* Clock.currentTimeMillis;
    const startedAtIso = DateTime.formatIso(DateTime.makeUnsafe(startedAt));
    const inputObservationId = observationIdForAction(action);

    yield* queued((bounded) => Effect.gen(function* () {
      if (requiresDesktop(action)) {
        yield* bounded(
          Effect.gen(function* () {
            yield* computerUse.ensureReady(session.key, desktop.computerUse, { cacheMs: COMPUTER_DESKTOP_READY_CACHE_MS });
            details.cursor = (yield* session.client.ensureReady).cursor;
          }),
          "Timed out waiting for the sandbox desktop and CUA gateway to become ready.",
          COMPUTER_START_TIMEOUT_MS,
        );
      }

      const observation = yield* requireCurrentObservation(action, session);
      const partial = yield* bounded(
        runOneAction(action, desktop, session.client, observation),
        `Timed out running CUA computer action ${action.type}.`,
      );
      Object.assign(details, partial);
      let outputObservation: CuaObservation | undefined;

      if (shouldCaptureAfter(action)) {
        const request = screenshotRequest(action, session);
        session.observationRequest = request;
        session.observationSequence += 1;
        const capture = captureCuaObservation(session.client, request, { sequence: session.observationSequence });
        const delayMs = captureDelayMs(action);
        const captured = yield* bounded(
          delayMs > 0 ? Effect.sleep(delayMs).pipe(Effect.andThen(capture)) : capture,
          "Timed out capturing the CUA desktop observation.",
        );
        session.lastObservation = captured;
        outputObservation = captured;
        details.screenshot = captured;
        details.display = { x: captured.origin.x, y: captured.origin.y, width: captured.width, height: captured.height };
      }

      const finishedAt = yield* Clock.currentTimeMillis;
      details.trajectory = recordTrajectory(session, {
        action: summary,
        startedAt: startedAtIso,
        durationMs: finishedAt - startedAt,
        status: "completed",
        inputObservationId,
        outputObservationId: outputObservation?.id,
        screenshotHash: outputObservation?.hash,
        effect: optionalString(partial.command?.effect),
        transportRetries: optionalNumber(partial.command?.transport_retries),
      });
    }).pipe(Effect.onError((cause) => Effect.gen(function* () {
      yield* computerUse.invalidate(session.key);
      const failedAt = yield* Clock.currentTimeMillis;
      recordTrajectory(session, {
        action: summary,
        startedAt: startedAtIso,
        durationMs: failedAt - startedAt,
        status: "failed",
        inputObservationId,
        error: compactDiagnostic(errorMessage(Cause.squash(cause))),
      });
    }))));

    details.recentTrajectory = session.trajectory.slice(-MAX_TRAJECTORY_RETURNED);
    return computerContentOutput(outputSummary(summary, details), details);
  });

  const execute = Effect.fn("computer.execute")(function* (action: ComputerAction) {
    if (computerOptions.recordingEnabled !== true && action.type === "start_recording") {
      return yield* new ComputerActionError({
        message: "Demo recording is disabled for this thread. Enable demo mode before starting a screen recording.",
      });
    }
    const { sandbox } = yield* sandboxes.session(sandboxOptions);
    if (!sandbox.desktop) return yield* new ComputerActionError({ message: "This sandbox has no desktop." });
    return yield* runAction(action, sandbox.desktop);
  });

  const recordingDescription = computerOptions.recordingEnabled === true
    ? "Sandbox recording actions are enabled."
    : "Starting a screen recording is disabled for this thread.";
  return tool<ComputerAction, ReturnType<typeof computerContentOutput>, Record<string, never>>({
    title: "computer",
    description: `Operate the selected sandbox's Linux desktop through CUA only. ${recordingDescription} `
      + "Use one action per call and use open_url directly for browser navigation. Capture a screenshot before "
      + "coordinate actions, then pass its exact observationId with every "
      + "coordinate action. Screenshot crops and window zooms persist, and all coordinates stay relative to the "
      + "latest returned image. Every visible action returns one fresh CUA observation.",
    inputSchema: computerInputSchema,
    toModelOutput: ({ output }) => output,
    execute: (action, { abortSignal }) => Effect.runPromiseWith(services)(execute(action), { signal: abortSignal }),
  });
});
