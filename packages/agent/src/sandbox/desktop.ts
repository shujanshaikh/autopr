import { DateTime, Duration, Effect, Option, Schedule, Schema } from "effect";

import { ComputerUseNotReadyError, SandboxError, SandboxProviderFailure, SandboxRefused } from "./errors";
import { runSandboxCommand, type SandboxCommandResult } from "./execute";
import type { SandboxSession } from "./handle";
import { SANDBOX_HOME } from "./repo-path";
import { sdkCall } from "./sdk-attach";

const DISPLAY = ":0";
const DESKTOP_COMMAND_TIMEOUT_SECONDS = 60;
const DESKTOP_READY_TIMEOUT_MS = 60_000;
const DESKTOP_READY_POLL = Duration.seconds(2);
const RECORDINGS_DIR = `${SANDBOX_HOME}/.autopr/recordings`;
const RECORDING_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const TYPE_DELAY_MS = 8;
export const MAX_TYPED_TEXT_LENGTH = 10_000;

export type MouseButton = "left" | "right" | "middle";
export type ScrollDirection = "up" | "down" | "left" | "right";

const BUTTONS: Record<MouseButton, number> = { left: 1, middle: 2, right: 3 };
const SCROLL_BUTTONS: Record<ScrollDirection, number> = { up: 4, down: 5, left: 6, right: 7 };

const KEY_NAMES: Record<string, string> = {
  enter: "Return",
  return: "Return",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  backspace: "BackSpace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  space: "space",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  arrowup: "Up",
  arrowdown: "Down",
  arrowleft: "Left",
  arrowright: "Right",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  pagedown: "Page_Down",
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  option: "alt",
  shift: "shift",
  meta: "super",
  cmd: "super",
  command: "super",
  super: "super",
  win: "super",
  "+": "plus",
  "-": "minus",
  "=": "equal",
  "/": "slash",
  "\\": "backslash",
  ".": "period",
  ",": "comma",
  ";": "semicolon",
  "'": "apostrophe",
  "`": "grave",
  "[": "bracketleft",
  "]": "bracketright",
};

export class DesktopRecording extends Schema.Class<DesktopRecording>("DesktopRecording")({
  id: Schema.String,
  title: Schema.optional(Schema.String),
  fileName: Schema.String,
  filePath: Schema.String,
  status: Schema.Literals(["recording", "completed"]),
  startTime: Schema.optional(Schema.String),
  endTime: Schema.optional(Schema.String),
  durationSeconds: Schema.optional(Schema.Number),
  sizeBytes: Schema.optional(Schema.Number),
}) {}

const decodeRecording = Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopRecording));
const encodeRecording = Schema.encodeEffect(Schema.fromJsonString(DesktopRecording));

export interface DesktopScreenshot {
  readonly data: string;
  readonly width: number;
  readonly height: number;
  readonly cursor?: { x: number; y: number };
}

export interface DesktopWindow {
  readonly id: string;
  readonly className: string;
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const refused = (session: SandboxSession, message: string) =>
  new SandboxError({ sandboxId: session.sandbox.id, reason: new SandboxRefused({ message }) });

const failed = (session: SandboxSession, message: string) =>
  new SandboxError({ sandboxId: session.sandbox.id, reason: new SandboxProviderFailure({ message }) });

const commandText = (result: SandboxCommandResult) => (result.stderr || result.stdout || result.output || "").trim();

export const desktopCommand = Effect.fnUntraced(function* (
  session: SandboxSession,
  command: string,
  options: { env?: Record<string, string>; timeoutSeconds?: number; failure?: string } = {},
) {
  const result = yield* runSandboxCommand(session, `set -eu\n${command}`, {
    cwd: SANDBOX_HOME,
    timeoutSeconds: options.timeoutSeconds ?? DESKTOP_COMMAND_TIMEOUT_SECONDS,
    env: { DISPLAY, XAUTHORITY: `${SANDBOX_HOME}/.Xauthority`, ...options.env },
  });
  if (result.exitCode === 0) return result.stdout ?? "";
  const detail = commandText(result);
  return yield* failed(session, `${options.failure ?? "The desktop command failed"}${detail ? `: ${detail}` : "."}`);
});

function integers(line: string | undefined) {
  return (line ?? "").trim().split(/\s+/).map((value) => Number.parseInt(value, 10));
}

export const displaySize = Effect.fnUntraced(function* (session: SandboxSession) {
  const [width, height] = integers(yield* desktopCommand(session, "xdotool getdisplaygeometry"));
  if (!width || !height) return yield* failed(session, "The sandbox desktop reported no display size.");
  return { width, height };
});

export const waitForDesktop = (session: SandboxSession) =>
  displaySize(session).pipe(
    Effect.retry({ schedule: Schedule.spaced(DESKTOP_READY_POLL), times: Math.ceil(DESKTOP_READY_TIMEOUT_MS / 2_000) }),
    Effect.mapError((error) => new ComputerUseNotReadyError({ message: `The sandbox desktop is not ready: ${error.message}` })),
  );

export const screenshot = Effect.fnUntraced(function* (session: SandboxSession) {
  const output = yield* desktopCommand(session, [
    'shot="$(mktemp --suffix=.png)"',
    "trap 'rm -f \"$shot\"' EXIT",
    'scrot --overwrite --pointer "$shot" >/dev/null',
    "xdotool getdisplaygeometry",
    "xdotool getmouselocation | sed -E 's/^x:([0-9]+) y:([0-9]+).*/\\1 \\2/'",
    'base64 -w0 "$shot"',
  ].join("\n"), { failure: "Could not capture the sandbox desktop" });
  const [size, cursor, data] = output.split("\n");
  const [width, height] = integers(size);
  const [x, y] = integers(cursor);
  if (!width || !height || !data) return yield* failed(session, "The sandbox desktop returned an empty screenshot.");
  return {
    data: data.trim(),
    width,
    height,
    cursor: Number.isFinite(x) && Number.isFinite(y) ? { x: x!, y: y! } : undefined,
  } satisfies DesktopScreenshot;
});

const point = ({ x, y }: { x: number; y: number }) => `${Math.round(x)} ${Math.round(y)}`;

export const moveMouse = (session: SandboxSession, target: { x: number; y: number }) =>
  desktopCommand(session, `xdotool mousemove --sync ${point(target)}`, { failure: "Could not move the pointer" });

export const click = (
  session: SandboxSession,
  target: { x: number; y: number },
  options: { button?: MouseButton; count?: number } = {},
) =>
  desktopCommand(
    session,
    `xdotool mousemove --sync ${point(target)} click --repeat ${options.count ?? 1} --delay 80 ${BUTTONS[options.button ?? "left"]}`,
    { failure: "Could not click" },
  );

export const drag = (
  session: SandboxSession,
  path: ReadonlyArray<{ x: number; y: number }>,
  options: { button?: MouseButton; durationMs?: number } = {},
) => {
  const [first, ...rest] = path;
  if (!first || rest.length === 0) return Effect.fail(refused(session, "A drag needs at least two points."));
  const button = BUTTONS[options.button ?? "left"];
  const pause = ((options.durationMs ?? 500) / rest.length / 1_000).toFixed(3);
  return desktopCommand(session, [
    `xdotool mousemove --sync ${point(first)} mousedown ${button}`,
    ...rest.map((step) => `sleep ${pause}; xdotool mousemove --sync ${point(step)}`),
    `xdotool mouseup ${button}`,
  ].join("\n"), { failure: "Could not drag" });
};

export const scroll = (
  session: SandboxSession,
  target: { x: number; y: number },
  direction: ScrollDirection,
  amount: number,
) =>
  desktopCommand(
    session,
    `xdotool mousemove --sync ${point(target)} click --repeat ${amount} --delay 40 ${SCROLL_BUTTONS[direction]}`,
    { failure: "Could not scroll" },
  );

const withTextFile = Effect.fnUntraced(function* (
  session: SandboxSession,
  text: string,
  command: string,
  options: { timeoutSeconds?: number; failure: string },
) {
  const file = `/tmp/autopr-text-${yield* Effect.sync(() => crypto.randomUUID())}`;
  yield* sdkCall(session.sandbox.id, () => session.sdk.files.write(file, text));
  return yield* desktopCommand(session, `trap 'rm -f "$AUTOPR_TEXT_FILE"' EXIT\n${command}`, {
    ...options,
    env: { AUTOPR_TEXT_FILE: file },
  });
});

export const typeText = (session: SandboxSession, text: string) =>
  withTextFile(session, text, `xdotool type --clearmodifiers --delay ${TYPE_DELAY_MS} --file "$AUTOPR_TEXT_FILE"`, {
    timeoutSeconds: 30 + Math.ceil((text.length * TYPE_DELAY_MS) / 1_000),
    failure: "Could not type",
  });

export function keyCombination(keys: ReadonlyArray<string>): string | undefined {
  const names = keys.map((key) => {
    const trimmed = key.trim();
    const named = KEY_NAMES[trimmed.toLowerCase()] ?? KEY_NAMES[trimmed];
    if (named) return named;
    const functionKey = trimmed.match(/^f(\d{1,2})$/i)?.[1];
    if (functionKey) return `F${functionKey}`;
    return trimmed;
  });
  return names.length > 0 && names.every((name) => /^[A-Za-z0-9_]+$/.test(name)) ? names.join("+") : undefined;
}

export const pressKeys = (session: SandboxSession, keys: ReadonlyArray<string>) => {
  const combination = keyCombination(keys);
  return combination
    ? desktopCommand(session, `xdotool key --clearmodifiers ${combination}`, { failure: "Could not press the keys" })
    : Effect.fail(refused(session, `Unsupported key combination: ${keys.join("+")}`));
};

export const listWindows = Effect.fnUntraced(function* (session: SandboxSession) {
  const output = yield* desktopCommand(session, "wmctrl -lGx", { failure: "Could not list the desktop windows" });
  return output.split("\n").flatMap((line): DesktopWindow[] => {
    const match = line.match(/^(0x[0-9a-f]+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+\S+\s?(.*)$/i);
    if (!match || match[2] === "-1") return [];
    return [{
      id: match[1]!,
      x: Number(match[3]),
      y: Number(match[4]),
      width: Number(match[5]),
      height: Number(match[6]),
      className: match[7]!,
      title: match[8]!.trim(),
    }];
  });
});

const windowId = (session: SandboxSession, id: string | number) => {
  const value = typeof id === "number" ? `0x${id.toString(16)}` : id.trim();
  return /^0x[0-9a-f]+$/i.test(value)
    ? Effect.succeed(value)
    : Effect.fail(refused(session, `Unknown window ID ${id}. Use an ID from the windows action.`));
};

export const focusWindow = (session: SandboxSession, id: string | number) =>
  Effect.flatMap(windowId(session, id), (value) =>
    desktopCommand(session, `wmctrl -i -a ${value}`, { failure: `Could not focus window ${value}` }));

export const maximizeWindow = (session: SandboxSession, id: string | number) =>
  Effect.flatMap(windowId(session, id), (value) =>
    desktopCommand(session, `wmctrl -i -r ${value} -b add,maximized_vert,maximized_horz`, {
      failure: `Could not maximize window ${value}`,
    }));

export const openUrl = (session: SandboxSession, url: string) =>
  desktopCommand(session, [
    'setsid -f google-chrome-stable --no-first-run --no-default-browser-check -- "$AUTOPR_URL" >/dev/null 2>&1 </dev/null',
    "for _ in $(seq 1 50); do",
    "  if xdotool search --onlyvisible --class chrom >/dev/null 2>&1; then exit 0; fi",
    "  sleep 0.2",
    "done",
    'echo "Chrome did not open a window within 10 seconds." >&2',
    "exit 1",
  ].join("\n"), { env: { AUTOPR_URL: url }, failure: "Could not open the browser" });

export const readClipboard = (session: SandboxSession) =>
  desktopCommand(session, "xclip -selection clipboard -o 2>/dev/null || true", { failure: "Could not read the clipboard" });

export const writeClipboard = (session: SandboxSession, text: string) =>
  withTextFile(session, text, 'xclip -selection clipboard -i "$AUTOPR_TEXT_FILE" >/dev/null 2>&1', {
    failure: "Could not write the clipboard",
  });

const recordingFiles = (session: SandboxSession, id: string) =>
  RECORDING_ID_PATTERN.test(id)
    ? Effect.succeed({ video: `${RECORDINGS_DIR}/${id}.mp4`, metadata: `${RECORDINGS_DIR}/${id}.json` })
    : Effect.fail(refused(session, "Invalid recording ID."));

export const recordingVideoPath = (id: string) =>
  RECORDING_ID_PATTERN.test(id) ? Option.some(`${RECORDINGS_DIR}/${id}.mp4`) : Option.none();

export const getRecording = Effect.fnUntraced(function* (session: SandboxSession, recordingId: string) {
  const files = yield* recordingFiles(session, recordingId);
  const raw = yield* sdkCall(session.sandbox.id, () => session.sdk.files.read(files.metadata));
  return yield* decodeRecording(raw).pipe(
    Effect.mapError(() => failed(session, `Invalid recording metadata for ${recordingId}.`)),
  );
});

export const startRecording = Effect.fnUntraced(function* (session: SandboxSession, title?: string) {
  const id = yield* Effect.sync(() => crypto.randomUUID());
  const files = yield* recordingFiles(session, id);
  const recording = new DesktopRecording({
    id,
    title,
    fileName: `${id}.mp4`,
    filePath: files.video,
    status: "recording",
    startTime: DateTime.formatIso(yield* DateTime.now),
  });
  yield* desktopCommand(session, [
    `mkdir -p '${RECORDINGS_DIR}'`,
    `printf '%s' "$AUTOPR_RECORDING_METADATA" > '${files.metadata}'`,
    'size="$(xdotool getdisplaygeometry | tr " " x)"',
    `setsid ffmpeg -y -f x11grab -framerate 30 -video_size "$size" -i ${DISPLAY} -c:v libx264 -preset veryfast`
      + ` -pix_fmt yuv420p '${files.video}' >'${files.video}.log' 2>&1 </dev/null &`,
    `printf '%s' "$!" > '${files.video}.pid'`,
    "sleep 1",
    `kill -0 "$(cat '${files.video}.pid')"`,
  ].join("\n"), {
    env: { AUTOPR_RECORDING_METADATA: yield* encodeRecording(recording).pipe(Effect.orDie) },
    failure: "Could not start the recording",
  });
  return recording;
});

export const stopRecording = Effect.fnUntraced(function* (session: SandboxSession, recordingId: string) {
  const files = yield* recordingFiles(session, recordingId);
  const size = yield* desktopCommand(session, [
    `pid="$(cat '${files.video}.pid' 2>/dev/null || true)"`,
    `if [ -n "$pid" ] && tr '\\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -qF '${files.video}'; then`,
    '  kill -INT "$pid" 2>/dev/null || true',
    '  for _ in $(seq 1 300); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done',
    '  if kill -0 "$pid" 2>/dev/null; then echo "ffmpeg is still finishing the video; stop the recording again." >&2; exit 1; fi',
    `  rm -f '${files.video}.pid'`,
    "fi",
    `test -s '${files.video}'`,
    `if ! ffprobe -v error '${files.video}' >/dev/null 2>&1; then echo "The recording did not finish cleanly and cannot be played." >&2; exit 1; fi`,
    `stat -c %s '${files.video}'`,
  ].join("\n"), { failure: "Could not stop the recording" });
  const existing = yield* getRecording(session, recordingId);
  const now = yield* DateTime.now;
  const startedAt = existing.startTime ? Option.getOrElse(DateTime.make(existing.startTime), () => now) : now;
  const stopped = new DesktopRecording({
    id: existing.id,
    title: existing.title,
    fileName: existing.fileName,
    filePath: existing.filePath,
    startTime: existing.startTime,
    status: "completed",
    endTime: DateTime.formatIso(now),
    durationSeconds: Math.max(0, Duration.toMillis(DateTime.distance(startedAt, now)) / 1_000),
    sizeBytes: Number.parseInt(size.trim(), 10) || undefined,
  });
  const encoded = yield* encodeRecording(stopped).pipe(Effect.orDie);
  yield* sdkCall(session.sandbox.id, () => session.sdk.files.write(files.metadata, encoded));
  return stopped;
});

export const listRecordings = (session: SandboxSession) =>
  sdkCall(session.sandbox.id, () => session.sdk.files.list(RECORDINGS_DIR)).pipe(
    Effect.orElseSucceed(() => []),
    Effect.flatMap((entries) =>
      Effect.forEach(
        entries.flatMap((entry) => entry.path.split("/").pop()?.match(/^([A-Za-z0-9_-]+)\.json$/)?.[1] ?? []),
        (id) => getRecording(session, id),
        { concurrency: 4 },
      )),
  );
