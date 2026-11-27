import { createHash } from "node:crypto";

import { Clock, DateTime, Effect, Option, Schema } from "effect";
import sharp from "sharp";

import { LenientOptional } from "../internal/schema";
import type { CuaClient } from "./cua-client";

/** A computer action the tool refused, or an image it could not process. */
export class ComputerActionError extends Schema.TaggedError<ComputerActionError>()("ComputerActionError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export type ScreenshotRegion = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type ScreenshotRequest = {
  format?: "jpeg" | "png";
  quality?: number;
  region?: ScreenshotRegion;
  windowId?: string | number;
};

export type CuaObservation = {
  id: string;
  data: string;
  mimeType: string;
  sizeBytes: number;
  cursorPosition?: { x: number; y: number };
  width: number;
  height: number;
  format: "jpeg" | "png";
  quality: number;
  origin: { x: number; y: number };
  sourceWidth: number;
  sourceHeight: number;
  screenWidth: number;
  screenHeight: number;
  scaleX: number;
  scaleY: number;
  hash: string;
  capturedAt: string;
  captureDurationMs: number;
  captureKind: "desktop_state" | "legacy_screenshot";
};

type RawCapture = {
  data: string;
  mimeType: string;
  sourceWidth?: number;
  sourceHeight?: number;
  screenWidth: number;
  screenHeight: number;
  cursorPosition?: { x: number; y: number };
  captureKind: CuaObservation["captureKind"];
};

const DEFAULT_FORMAT = "png";
const DEFAULT_QUALITY = 85;

const Point = Schema.Struct({ x: Schema.Finite, y: Schema.Finite });
const ImageData = Schema.Struct({ image_data: Schema.String });
const DesktopState = Schema.Struct({
  screen_width: Schema.Finite,
  screen_height: Schema.Finite,
  screenshot_width: LenientOptional(Schema.Finite),
  screenshot_height: LenientOptional(Schema.Finite),
});
const ScreenSize = Schema.Struct({ size: Schema.Struct({ width: Schema.Finite, height: Schema.Finite }) });
const CursorPosition = Schema.Struct({ position: Point });
const WindowPosition = Point;
const WindowSize = Schema.Struct({ width: Schema.Finite, height: Schema.Finite });

const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, value: unknown) =>
  Schema.decodeUnknownOption(schema)(value);

const refuse = (message: string) => new ComputerActionError({ message });

function imageData(response: unknown, fallbackMimeType: string) {
  return Option.match(decode(ImageData, response), {
    onNone: () => Effect.fail(refuse("CUA did not return screenshot data.")),
    onSome: ({ image_data: raw }) => {
      const match = raw.match(/^data:(?<mediaType>[^;]+);base64,(?<data>.+)$/s);
      return Effect.succeed({
        data: match?.groups?.data ?? raw,
        mimeType: match?.groups?.mediaType ?? fallbackMimeType,
      });
    },
  });
}

const rawCapture = Effect.fnUntraced(function* (cua: CuaClient) {
  if (yield* cua.supports("get_desktop_state")) {
    const desktop = yield* cua.command("get_desktop_state");
    const { data, mimeType } = yield* imageData(desktop, "image/png");
    const state = Option.getOrUndefined(decode(DesktopState, desktop));
    if (!state?.screen_width || !state.screen_height) {
      return yield* refuse("CUA desktop state did not include valid screen dimensions.");
    }
    return {
      data,
      mimeType,
      sourceWidth: state.screenshot_width,
      sourceHeight: state.screenshot_height,
      screenWidth: state.screen_width,
      screenHeight: state.screen_height,
      captureKind: "desktop_state",
    } satisfies RawCapture;
  }

  const [shot, size, cursor] = yield* Effect.all([
    cua.command("screenshot", { format: "png", quality: 95 }),
    cua.command("get_screen_size"),
    cua.command("get_cursor_position").pipe(Effect.option),
  ], { concurrency: "unbounded" });
  const screen = Option.getOrUndefined(decode(ScreenSize, size))?.size;
  if (!screen?.width || !screen.height) return yield* refuse("CUA returned an invalid desktop size.");
  const { data, mimeType } = yield* imageData(shot, "image/png");
  return {
    data,
    mimeType,
    screenWidth: screen.width,
    screenHeight: screen.height,
    cursorPosition: Option.getOrUndefined(Option.flatMap(cursor, (response) => decode(CursorPosition, response)))?.position,
    captureKind: "legacy_screenshot",
  } satisfies RawCapture;
});

function imageWork<A>(operation: () => Promise<A>, message: string) {
  return Effect.tryPromise({ try: operation, catch: (cause) => new ComputerActionError({ message, cause }) });
}

const imageDimensions = Effect.fnUntraced(function* (buffer: Buffer, raw: RawCapture) {
  if (raw.sourceWidth && raw.sourceHeight) return { width: raw.sourceWidth, height: raw.sourceHeight };
  const metadata = yield* imageWork(() => sharp(buffer).metadata(), "CUA screenshot dimensions are unavailable.");
  if (!metadata.width || !metadata.height) return yield* refuse("CUA screenshot dimensions are unavailable.");
  return { width: metadata.width, height: metadata.height };
});

const windowRegion = Effect.fnUntraced(function* (
  cua: CuaClient,
  windowId: string | number,
  source: { width: number; height: number },
  screen: { width: number; height: number },
) {
  const [position, size] = yield* Effect.all([
    cua.command("get_window_position", { window_id: windowId }),
    cua.command("get_window_size", { window_id: windowId }),
  ], { concurrency: "unbounded" });
  const point = Option.getOrUndefined(decode(WindowPosition, position));
  const bounds = Option.getOrUndefined(decode(WindowSize, size));
  if (!point || !bounds?.width || !bounds.height) {
    return yield* refuse(`CUA could not read bounds for window ${windowId}.`);
  }
  const scaleX = source.width / screen.width;
  const scaleY = source.height / screen.height;
  return {
    x: Math.max(0, Math.floor(point.x * scaleX)),
    y: Math.max(0, Math.floor(point.y * scaleY)),
    width: Math.max(1, Math.ceil(bounds.width * scaleX)),
    height: Math.max(1, Math.ceil(bounds.height * scaleY)),
  } satisfies ScreenshotRegion;
});

function boundedRegion(region: ScreenshotRegion, source: { width: number; height: number }) {
  if (
    region.x < 0
    || region.y < 0
    || region.width < 1
    || region.height < 1
    || region.x >= source.width
    || region.y >= source.height
  ) {
    return Effect.fail(refuse(`Screenshot region is outside the ${source.width}x${source.height} CUA desktop image.`));
  }
  return Effect.succeed({
    x: region.x,
    y: region.y,
    width: Math.min(region.width, source.width - region.x),
    height: Math.min(region.height, source.height - region.y),
  });
}

const processCapture = Effect.fnUntraced(function* (cua: CuaClient, raw: RawCapture, request: ScreenshotRequest) {
  const sourceBuffer = Buffer.from(raw.data, "base64");
  const source = yield* imageDimensions(sourceBuffer, raw);
  const requestedRegion = request.windowId !== undefined
    ? yield* windowRegion(cua, request.windowId, source, { width: raw.screenWidth, height: raw.screenHeight })
    : request.region;
  const region = requestedRegion
    ? yield* boundedRegion(requestedRegion, source)
    : { x: 0, y: 0, width: source.width, height: source.height };
  const format = request.format ?? DEFAULT_FORMAT;
  const quality = request.quality ?? DEFAULT_QUALITY;
  const needsTransform = requestedRegion !== undefined || format !== raw.mimeType.split("/").at(-1);
  const output = needsTransform
    ? yield* imageWork(() => {
        const pipeline = sharp(sourceBuffer).extract({
          left: region.x,
          top: region.y,
          width: region.width,
          height: region.height,
        });
        return (format === "jpeg" ? pipeline.jpeg({ quality }) : pipeline.png()).toBuffer();
      }, "Could not crop or convert the CUA screenshot.")
    : sourceBuffer;

  const scaleX = raw.screenWidth / source.width;
  const scaleY = raw.screenHeight / source.height;
  const cursorInSource = raw.cursorPosition
    ? { x: raw.cursorPosition.x / scaleX - region.x, y: raw.cursorPosition.y / scaleY - region.y }
    : undefined;
  const cursorPosition = cursorInSource
    && cursorInSource.x >= 0
    && cursorInSource.y >= 0
    && cursorInSource.x < region.width
    && cursorInSource.y < region.height
    ? { x: Math.round(cursorInSource.x), y: Math.round(cursorInSource.y) }
    : undefined;
  return {
    data: output.toString("base64"),
    mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
    sizeBytes: output.byteLength,
    cursorPosition,
    width: region.width,
    height: region.height,
    format,
    quality,
    origin: { x: region.x, y: region.y },
    sourceWidth: source.width,
    sourceHeight: source.height,
    screenWidth: raw.screenWidth,
    screenHeight: raw.screenHeight,
    scaleX,
    scaleY,
    hash: createHash("sha256").update(output).digest("hex"),
    captureKind: raw.captureKind,
  };
});

/** Captures the desktop, cropped and converted as `request` asks, as observation number `sequence`. */
export const captureCuaObservation = Effect.fn("captureCuaObservation")(function* (
  cua: CuaClient,
  request: ScreenshotRequest,
  options: { sequence: number },
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const capture = yield* processCapture(cua, yield* rawCapture(cua), request);
  const finishedAt = yield* DateTime.now;
  return {
    ...capture,
    id: `obs-${options.sequence}-${capture.hash.slice(0, 12)}`,
    capturedAt: DateTime.formatIso(finishedAt),
    captureDurationMs: DateTime.toEpochMillis(finishedAt) - startedAt,
  } satisfies CuaObservation;
});

/** Maps a point in `observation`'s image to screen coordinates, refusing one outside the image. */
export function observationPointToScreen(
  observation: CuaObservation,
  point: { x: number; y: number },
): Effect.Effect<{ x: number; y: number }, ComputerActionError> {
  if (point.x < 0 || point.y < 0 || point.x >= observation.width || point.y >= observation.height) {
    return Effect.fail(refuse(
      `Coordinate (${point.x}, ${point.y}) is outside observation ${observation.id} `
      + `at ${observation.width}x${observation.height}.`,
    ));
  }
  return Effect.succeed({
    x: Math.round((observation.origin.x + point.x) * observation.scaleX),
    y: Math.round((observation.origin.y + point.y) * observation.scaleY),
  });
}
