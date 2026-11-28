import { createHash } from "node:crypto";

import { Clock, DateTime, Effect, Schema } from "effect";
import sharp from "sharp";

import { listWindows, screenshot } from "../sandbox/desktop";
import type { SandboxSession } from "../sandbox/handle";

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

export type DesktopObservation = {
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
  screenWidth: number;
  screenHeight: number;
  hash: string;
  capturedAt: string;
  captureDurationMs: number;
};

const DEFAULT_FORMAT = "png";
const DEFAULT_QUALITY = 85;

const refuse = (message: string) => new ComputerActionError({ message });

const windowRegion = Effect.fnUntraced(function* (session: SandboxSession, windowId: string | number) {
  const id = typeof windowId === "number" ? `0x${windowId.toString(16)}` : windowId.trim().toLowerCase();
  const window = (yield* listWindows(session)).find((candidate) =>
    candidate.id.toLowerCase() === id || Number.parseInt(candidate.id, 16) === Number.parseInt(id, 16));
  if (!window) return yield* refuse(`Window ${windowId} is not open. Use the windows action to find one.`);
  return { x: Math.max(0, window.x), y: Math.max(0, window.y), width: window.width, height: window.height };
});

function boundedRegion(region: ScreenshotRegion, screen: { width: number; height: number }) {
  if (
    region.x < 0
    || region.y < 0
    || region.width < 1
    || region.height < 1
    || region.x >= screen.width
    || region.y >= screen.height
  ) {
    return Effect.fail(refuse(`Screenshot region is outside the ${screen.width}x${screen.height} desktop.`));
  }
  return Effect.succeed({
    x: region.x,
    y: region.y,
    width: Math.min(region.width, screen.width - region.x),
    height: Math.min(region.height, screen.height - region.y),
  });
}

export const captureObservation = Effect.fn("captureObservation")(function* (
  session: SandboxSession,
  request: ScreenshotRequest,
  options: { sequence: number },
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const shot = yield* screenshot(session);
  const screen = { width: shot.width, height: shot.height };
  const requestedRegion = request.windowId !== undefined ? yield* windowRegion(session, request.windowId) : request.region;
  const region = requestedRegion
    ? yield* boundedRegion(requestedRegion, screen)
    : { x: 0, y: 0, ...screen };
  const format = request.format ?? DEFAULT_FORMAT;
  const quality = request.quality ?? DEFAULT_QUALITY;
  const source = Buffer.from(shot.data, "base64");
  const output = requestedRegion !== undefined || format !== "png"
    ? yield* Effect.tryPromise({
        try: () => {
          const pipeline = sharp(source).extract({ left: region.x, top: region.y, width: region.width, height: region.height });
          return (format === "jpeg" ? pipeline.jpeg({ quality }) : pipeline.png()).toBuffer();
        },
        catch: (cause) => new ComputerActionError({ message: "Could not crop or convert the screenshot.", cause }),
      })
    : source;

  const cursor = shot.cursor && { x: shot.cursor.x - region.x, y: shot.cursor.y - region.y };
  const hash = createHash("sha256").update(output).digest("hex");
  const finishedAt = yield* DateTime.now;
  return {
    id: `obs-${options.sequence}-${hash.slice(0, 12)}`,
    data: output.toString("base64"),
    mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
    sizeBytes: output.byteLength,
    cursorPosition: cursor && cursor.x >= 0 && cursor.y >= 0 && cursor.x < region.width && cursor.y < region.height
      ? cursor
      : undefined,
    width: region.width,
    height: region.height,
    format,
    quality,
    origin: { x: region.x, y: region.y },
    screenWidth: screen.width,
    screenHeight: screen.height,
    hash,
    capturedAt: DateTime.formatIso(finishedAt),
    captureDurationMs: DateTime.toEpochMillis(finishedAt) - startedAt,
  } satisfies DesktopObservation;
});

export function observationPointToScreen(
  observation: DesktopObservation,
  point: { x: number; y: number },
): Effect.Effect<{ x: number; y: number }, ComputerActionError> {
  if (point.x < 0 || point.y < 0 || point.x >= observation.width || point.y >= observation.height) {
    return Effect.fail(refuse(
      `Coordinate (${point.x}, ${point.y}) is outside observation ${observation.id} `
      + `at ${observation.width}x${observation.height}.`,
    ));
  }
  return Effect.succeed({ x: observation.origin.x + point.x, y: observation.origin.y + point.y });
}
