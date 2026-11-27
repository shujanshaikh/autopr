import {
  Cache,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Ref,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { Keyed } from "../internal/keyed";
import { LenientOptional } from "../internal/schema";
import { Sandboxes } from "../sandbox/sandboxes";
import { ComputerUseNotReadyError, errorMessage, type SandboxError } from "../sandbox/errors";
import { runSandboxCommand } from "../sandbox/execute";
import type { SandboxHandle, SandboxSession, SandboxSessionOptions } from "../sandbox/handle";
import { sandboxUserHome } from "../sandbox/repo-path";

/** How long one computer tool action may take, CUA gateway requests included. */
export const COMPUTER_ACTION_TIMEOUT_MS = 120_000;
const CUA_DISPLAY = ":1";
const CUA_SERVER_PORT = 8_765;
// Two idempotent attempts fit inside COMPUTER_ACTION_TIMEOUT_MS.
const CUA_REQUEST_TIMEOUT_MS = 55_000;
const CUA_SERVER_READY_TIMEOUT_MS = 45_000;
const CUA_SERVER_READY_POLL_MS = 500;
const CUA_PREVIEW_URL_TTL_SECONDS = 10 * 60;
const CUA_PREVIEW_URL_REFRESH_MARGIN_MS = 30_000;
const CUA_CURSOR_RECOVERY_COOLDOWN_MS = 60_000;
const CUA_READY_CACHE_MS = 60_000;
const CUA_GATEWAY_PACKAGE = "autopr-cua-gateway";
const POINTER_CACHE_CAPACITY = 1_024;

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 502, 503, 504]);
const REFRESHABLE_PREVIEW_HTTP_STATUSES = new Set([401, 403, 404]);
const IDEMPOTENT_CUA_COMMANDS = new Set([
  "version",
  "get_desktop_state",
  "get_capture_scope_state",
  "get_current_window_id",
  "get_application_windows",
  "get_window_name",
  "get_window_size",
  "get_window_position",
  "get_cursor_position",
  "get_screen_size",
  "get_agent_cursor_state",
  "copy_to_clipboard",
  "screenshot",
]);

const REQUIRED_CUA_COMMANDS = [
  "version",
  "open",
  "get_current_window_id",
  "get_application_windows",
  "get_window_name",
  "get_window_size",
  "get_window_position",
  "activate_window",
  "maximize_window",
  "move_cursor",
  "left_click",
  "middle_click",
  "right_click",
  "double_click",
  "drag",
  "scroll_direction",
  "type_text",
  "press_key",
  "hotkey",
  "screenshot",
  "get_cursor_position",
  "get_screen_size",
  "copy_to_clipboard",
  "set_clipboard",
] as const;

const CUA_AGENT_CURSOR_COMMANDS = ["get_agent_cursor_state", "set_agent_cursor_enabled"] as const;
const REQUIRED_CUA_AGENT_CURSOR_COMMANDS = ["get_agent_cursor_state"] as const;

/** The CUA gateway or its desktop failed a request. */
export class CuaGatewayError extends Schema.TaggedError<CuaGatewayError>()("CuaGatewayError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export type CuaError = CuaGatewayError | ComputerUseNotReadyError | SandboxError;

const CursorMotion = Schema.Struct({
  start_handle: Schema.Number,
  end_handle: Schema.Number,
  arc_size: Schema.Number,
  arc_flow: Schema.Number,
  spring: Schema.Number,
  glide_duration_ms: Schema.Number,
  dwell_after_click_ms: Schema.Number,
  idle_hide_ms: Schema.Number,
  turn_radius: Schema.Number,
});
export type CuaAgentCursorMotion = typeof CursorMotion.Type;

const UnknownRecord = Schema.Record(Schema.String, Schema.Unknown);
/** The gateway's agent cursor state. A field of the wrong type reads as absent. */
const CursorState = Schema.Struct({
  enabled: Schema.optional(Schema.Unknown),
  implicit: Schema.optional(Schema.Unknown),
  label_visible: Schema.optional(Schema.Unknown),
  session: Schema.optional(Schema.Unknown),
  theme: Schema.optional(Schema.Unknown),
  runtime_mode: Schema.optional(Schema.Unknown),
  motion: Schema.optional(Schema.Unknown),
  visual_state: Schema.optional(Schema.Unknown),
  render_ready: Schema.optional(Schema.Unknown),
  capture_ready: Schema.optional(Schema.Unknown),
  capture: Schema.optional(Schema.Unknown),
  overlay: Schema.optional(Schema.Unknown),
});
const CursorTheme = Schema.Struct({
  id: LenientOptional(Schema.String),
  reduced_motion: LenientOptional(Schema.Literals(["auto", "on", "off"])),
});

const decodeOption = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (value: unknown) => Option.getOrUndefined(Schema.decodeUnknownOption(schema)(value));
const decodeRecord = decodeOption(UnknownRecord);
const decodeString = decodeOption(Schema.String);
const decodeBoolean = decodeOption(Schema.Boolean);
const decodeMotion = decodeOption(CursorMotion);
const decodeTheme = decodeOption(CursorTheme);
const decodeRuntimeMode = decodeOption(Schema.Literals(["daemon", "embedded"]));

export type CuaAgentCursorStatus = {
  available: boolean;
  enabled: boolean;
  implicit?: boolean;
  labelVisible?: boolean;
  session?: string;
  theme?: string;
  reducedMotion?: "auto" | "on" | "off";
  motion?: CuaAgentCursorMotion;
  visualState?: Record<string, unknown>;
  runtimeMode?: "daemon" | "embedded";
  renderReady?: boolean;
  captureReady?: boolean;
  capture?: Record<string, unknown>;
  overlay?: Record<string, unknown>;
  capabilities: string[];
  reason?: string;
  error?: string;
  recoveryAttempted?: boolean;
};

const ServerStatus = Schema.StructWithRest(Schema.Struct({
  status: Schema.Literal("ok"),
  os_type: Schema.optional(Schema.String),
  features: Schema.optional(Schema.Array(Schema.Unknown)),
}), [UnknownRecord]);

export type CuaServerStatus = typeof ServerStatus.Type & {
  backend?: "cua-driver" | "native";
  cursor?: CuaAgentCursorStatus;
};

export type CuaCommandResponse = Record<string, unknown> & { success: true };

const CommandManifest = Schema.Struct({ commands: UnknownRecord });
const ScreenSize = Schema.Struct({ size: Schema.Struct({ width: Schema.Number, height: Schema.Number }) });
const CommandResult = Schema.fromJsonString(UnknownRecord);

/** A gateway command result from its JSON body, or the first SSE `data:` frame of an older gateway. */
export const parseCuaCommandResponse = Effect.fnUntraced(function* (body: string) {
  const trimmed = body.trim();
  const dataFrame = body.split(/\r?\n/).find((line) => line.startsWith("data: "));
  const payload = trimmed.startsWith("{") ? trimmed : dataFrame?.slice(6);
  if (!payload) return yield* new CuaGatewayError({ message: "CUA gateway returned no JSON command result." });

  const parsed = yield* Schema.decodeUnknownEffect(CommandResult)(payload).pipe(
    Effect.mapError((cause) => new CuaGatewayError({ message: `CUA gateway returned invalid JSON: ${cause.message}`, cause })),
  );
  if (parsed.success !== true) {
    const detail = Predicate.isString(parsed.error) ? parsed.error : "unknown CUA command failure";
    return yield* new CuaGatewayError({ message: `CUA gateway command failed: ${detail}` });
  }
  return { ...parsed, success: true } as CuaCommandResponse;
});

export function cuaBootstrapCommand(): string {
  return [
    "set -eu",
    'IMAGE_LAUNCHER="/opt/autopr/bin/autopr-cua-gateway"',
    'if [ -x "$IMAGE_LAUNCHER" ]; then exec "$IMAGE_LAUNCHER"; fi',
    'echo "AutoPR CUA gateway is missing from this sandbox image; rebuild and roll out the provider template." >&2',
    "exit 127",
  ].join("\n");
}

function appendUrlPath(baseUrl: string, path: string): string {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${path.replace(/^\//, "")}`;
  return url.toString();
}

function cursorStatus(
  backend: "cua-driver" | "native",
  commandManifest: Record<string, unknown>,
  state?: CuaCommandResponse,
): CuaAgentCursorStatus {
  const capabilities = CUA_AGENT_CURSOR_COMMANDS.filter((command) => command in commandManifest);
  if (backend === "native") {
    return {
      available: false,
      enabled: false,
      capabilities,
      reason: "CUA Driver is unavailable; native computer use and sandbox recording remain active.",
    };
  }
  if (!REQUIRED_CUA_AGENT_CURSOR_COMMANDS.every((command) => capabilities.includes(command))) {
    const missing = REQUIRED_CUA_AGENT_CURSOR_COMMANDS.filter((command) => !(command in commandManifest));
    return {
      available: false,
      enabled: false,
      capabilities,
      reason: `CUA Driver does not expose the required agent cursor commands: ${missing.join(", ")}.`,
    };
  }

  const fields = Option.getOrElse(Schema.decodeUnknownOption(CursorState)(state ?? {}), () => ({}) as typeof CursorState.Type);
  const theme = decodeTheme(fields.theme);
  return {
    available: true,
    enabled: fields.enabled === true,
    implicit: fields.implicit === true,
    labelVisible: decodeBoolean(fields.label_visible),
    session: decodeString(fields.session),
    theme: theme?.id,
    reducedMotion: theme?.reduced_motion,
    motion: decodeMotion(fields.motion),
    visualState: decodeRecord(fields.visual_state),
    runtimeMode: decodeRuntimeMode(fields.runtime_mode),
    renderReady: fields.render_ready === true,
    captureReady: fields.capture_ready === true,
    capture: decodeRecord(fields.capture),
    overlay: decodeRecord(fields.overlay),
    capabilities,
  };
}

function isLabelSafeCursor(status: CuaServerStatus): boolean {
  const cursor = status.cursor;
  return status.backend === "cua-driver"
    && cursor?.available === true
    && cursor.implicit === true
    && cursor.labelVisible === false
    && cursor.session === undefined
    && cursor.theme === "cua.default"
    && (cursor.runtimeMode === "embedded" || cursor.runtimeMode === "daemon")
    && (cursor.enabled || cursor.runtimeMode === "embedded")
    && !cursor.error;
}

type PointerRequest = { session: SandboxSession; mode: "native" | "overlay" };

/** One sandbox desktop's CUA gateway, for one tool session. */
export interface CuaClient {
  /** Runs a gateway command. Idempotent commands are retried once after a transient failure. */
  command(command: string, params?: Record<string, unknown>): Effect.Effect<CuaCommandResponse, CuaError>;
  /** Whether the gateway listed `command` when it was last inspected. */
  supports(command: string): Effect.Effect<boolean>;
  /** The gateway's status, backend, and agent cursor. */
  readonly inspect: Effect.Effect<CuaServerStatus, CuaError>;
  /** Starts the gateway when needed and makes the pointer safe to record; trusted for a minute once ready. */
  readonly ensureReady: Effect.Effect<CuaServerStatus, CuaError>;
}

/** CUA gateway clients. Gateway restarts and pointer setup are shared by every client of a sandbox. */
export class CuaGateway extends Context.Service<CuaGateway, {
  client(options: SandboxSessionOptions & { sandboxId: string }): Effect.Effect<CuaClient>;
}>()("@autopr/agent/tools/CuaGateway") {
  static readonly layerNoDeps = Layer.effect(CuaGateway, Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const sandboxes = yield* Sandboxes;
    const scope = yield* Effect.scope;

    const run = (session: SandboxSession, command: string, env: Record<string, string>, timeoutSeconds: number) =>
      runSandboxCommand(session, command, { cwd: sandboxUserHome(session.provider), timeoutSeconds, env });

    const startServer = Effect.fnUntraced(function* (session: SandboxSession) {
      const result = yield* run(session, cuaBootstrapCommand(), {
        CUA_PORT: String(CUA_SERVER_PORT),
        DISPLAY: CUA_DISPLAY,
        XDG_RUNTIME_DIR: "/tmp/autopr-cua-runtime",
      }, 7 * 60);
      if (result.timedOut || result.exitCode !== 0) {
        const diagnostic = result.stderr || result.stdout || result.output || "unknown startup failure";
        return yield* new CuaGatewayError({ message: `Could not start the CUA gateway in the sandbox: ${diagnostic}` });
      }
    });

    // One gateway restart per sandbox at a time, at most once a minute unless it failed.
    const recoveryLock = yield* Semaphore.make(1);
    const recoveries = new Map<string, { attemptedAt: number; fiber?: Fiber.Fiber<void, CuaError> }>();
    const beginRecovery = (session: SandboxSession) => recoveryLock.withPermits(1)(Effect.gen(function* () {
      const sandboxId = session.sandbox.id;
      const existing = recoveries.get(sandboxId);
      if (existing?.fiber) return existing.fiber;
      const now = yield* Clock.currentTimeMillis;
      if (existing && now - existing.attemptedAt < CUA_CURSOR_RECOVERY_COOLDOWN_MS) return undefined;
      // Settled restarts past their cooldown no longer hold anything back.
      for (const [id, recovery] of recoveries) {
        if (!recovery.fiber && now - recovery.attemptedAt >= CUA_CURSOR_RECOVERY_COOLDOWN_MS) recoveries.delete(id);
      }
      const entry: { attemptedAt: number; fiber?: Fiber.Fiber<void, CuaError> } = { attemptedAt: now };
      recoveries.set(sandboxId, entry);
      entry.fiber = yield* startServer(session).pipe(
        Effect.onExit((exit) => Effect.sync(() => {
          entry.fiber = undefined;
          if (Exit.isFailure(exit) && recoveries.get(sandboxId) === entry) recoveries.delete(sandboxId);
        })),
        Effect.forkIn(scope),
      );
      return entry.fiber;
    }));

    // Pointer setup runs once per provider wrapper and mode; a failure is retried next time.
    const setPointer = Effect.fnUntraced(function* ({ session, mode }: PointerRequest) {
      const theme = mode === "overlay" ? "AutoPRHidden" : "Adwaita";
      const result = yield* run(session, [
        "set -eu",
        `export XCURSOR_THEME="${theme}"`,
        'if command -v xfconf-query >/dev/null 2>&1; then',
        `  xfconf-query -c xsettings -p /Gtk/CursorThemeName -s "${theme}" >/dev/null 2>&1 || true`,
        '  xfconf-query -c xsettings -p /Gtk/CursorThemeSize -s 32 >/dev/null 2>&1 || true',
        "fi",
        mode === "overlay"
          ? 'if command -v xsetroot >/dev/null 2>&1; then xsetroot -xcf /usr/share/icons/AutoPRHidden/cursors/left_ptr 32; fi'
          : 'if command -v xsetroot >/dev/null 2>&1; then xsetroot -cursor_name left_ptr; fi',
      ].join("\n"), { DISPLAY: CUA_DISPLAY }, 15);
      if (result.timedOut || result.exitCode !== 0) {
        const diagnostic = result.stderr || result.stdout || result.output || "unknown pointer setup failure";
        return yield* new CuaGatewayError({ message: `Could not configure the ${mode} sandbox pointer mode: ${diagnostic}` });
      }
    });
    const pointers = yield* Cache.makeWith(({ payload }: Keyed<PointerRequest>) => setPointer(payload), {
      capacity: POINTER_CACHE_CAPACITY,
      timeToLive: (exit) => Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
    });
    // A new handle is a new connection, whose pointer mode is set again.
    const handleIds = new WeakMap<SandboxHandle, string>();
    const handleId = (handle: SandboxHandle) => Effect.sync(() => {
      const existing = handleIds.get(handle);
      if (existing) return existing;
      const id = crypto.randomUUID();
      handleIds.set(handle, id);
      return id;
    });

    const client = Effect.fnUntraced(function* (options: SandboxSessionOptions & { sandboxId: string }) {
      const session = sandboxes.session(options);
      const commandNames = yield* Ref.make<ReadonlySet<string>>(new Set());
      const readyStatus = yield* Ref.make(Option.none<{ status: CuaServerStatus; expiresAt: number }>());

      const previewUrl = Effect.gen(function* () {
        const { sandbox } = yield* session;
        if (!sandbox.desktop) return yield* new CuaGatewayError({ message: "This sandbox has no desktop." });
        return yield* sandbox.desktop.previewUrl(CUA_SERVER_PORT, CUA_PREVIEW_URL_TTL_SECONDS);
      });
      const [baseUrl, invalidateUrl] = yield* Effect.cachedInvalidateWithTTL(
        previewUrl,
        (exit) => Exit.isSuccess(exit)
          ? Duration.millis(CUA_PREVIEW_URL_TTL_SECONDS * 1_000 - CUA_PREVIEW_URL_REFRESH_MARGIN_MS)
          : Duration.zero,
      );
      const invalidateConnection = invalidateUrl.pipe(Effect.andThen(Ref.set(readyStatus, Option.none())));

      /** Sends `request` and reads its body, failing once CUA_REQUEST_TIMEOUT_MS passes. */
      const send = (path: string, request: (url: string) => HttpClientRequest.HttpClientRequest) =>
        baseUrl.pipe(
          Effect.flatMap((url) => http.execute(request(appendUrlPath(url, path)))),
          Effect.flatMap((response) => Effect.map(response.text, (body) => ({ body, status: response.status }))),
          Effect.catchTag("HttpClientError", (error) => Effect.fail(new CuaGatewayError({
            // A transport failure reads as what fetch threw, such as "connection refused".
            message: errorMessage(error.reason.cause ?? error),
            cause: error,
          }))),
          Effect.timeoutOrElse({
            duration: CUA_REQUEST_TIMEOUT_MS,
            orElse: () => Effect.fail(new CuaGatewayError({
              message: `CUA gateway request timed out after ${CUA_REQUEST_TIMEOUT_MS}ms.`,
            })),
          }),
          Effect.tapError(() => invalidateConnection),
        );

      /**
       * Sends one request, and a second after invalidating the connection when the
       * first gets a stale-preview status, or a transient failure on an idempotent request.
       */
      const request = (
        path: string,
        build: (url: string) => HttpClientRequest.HttpClientRequest,
        retryTransientFailure: boolean,
      ) => {
        const retry = send(path, build).pipe(Effect.map((result) => ({ ...result, retries: 1 })));
        return send(path, build).pipe(Effect.matchEffect({
          onFailure: (error) => retryTransientFailure ? retry : Effect.fail(error),
          onSuccess: (result) => {
            const refreshPreview = REFRESHABLE_PREVIEW_HTTP_STATUSES.has(result.status);
            const retryTransient = retryTransientFailure && RETRYABLE_HTTP_STATUSES.has(result.status);
            if (!refreshPreview && !retryTransient) return Effect.succeed({ ...result, retries: 0 });
            return invalidateConnection.pipe(Effect.andThen(retry));
          },
        }));
      };

      const getJson = Effect.fnUntraced(function* <S extends Schema.Top & { readonly DecodingServices: never }>(
        path: string,
        schema: S,
        invalid: string,
      ) {
        const { body, status } = yield* request(path, (url) => HttpClientRequest.get(url).pipe(HttpClientRequest.acceptJson), true);
        if (status < 200 || status >= 300) {
          return yield* new CuaGatewayError({ message: `CUA gateway ${path} failed with HTTP ${status}.` });
        }
        return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body).pipe(
          Effect.mapError((cause) => new CuaGatewayError({ message: invalid, cause })),
        );
      });

      const status = getJson("/status", ServerStatus, "CUA gateway status response was invalid.");

      const command = Effect.fn("CuaClient.command")(function* (
        name: string,
        params?: Record<string, unknown>,
      ): Effect.fn.Return<CuaCommandResponse, CuaError> {
        const { body, status, retries } = yield* request(
          "/cmd",
          (url) => HttpClientRequest.post(url).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bodyJsonUnsafe(params && Object.keys(params).length > 0
              ? { command: name, params }
              : { command: name }),
          ),
          IDEMPOTENT_CUA_COMMANDS.has(name),
        );
        if (status < 200 || status >= 300) {
          yield* invalidateConnection;
          const parsed = yield* Effect.result(parseCuaCommandResponse(body));
          return yield* new CuaGatewayError({
            message: Result.isFailure(parsed)
              ? `CUA gateway command ${name} failed with HTTP ${status}: ${parsed.failure.message}`
              : `CUA gateway command ${name} failed with HTTP ${status}.`,
          });
        }
        const result = yield* parseCuaCommandResponse(body).pipe(
          Effect.tapError(() => Ref.set(readyStatus, Option.none())),
        );
        if (result.effect === "refused") {
          const detail = Predicate.isString(result.text) ? result.text : `CUA reported action effect ${result.effect}`;
          return yield* new CuaGatewayError({ message: `CUA command ${name} was refused: ${detail}` });
        }
        return retries > 0 ? { ...result, transport_retries: retries } : result;
      });

      const inspect = Effect.gen(function* () {
        const [serverStatus, manifest, version, screen] = yield* Effect.all([
          status,
          getJson("/commands", CommandManifest, "CUA gateway command manifest was invalid."),
          command("version"),
          command("get_screen_size"),
        ], { concurrency: "unbounded" });

        if (serverStatus.os_type && serverStatus.os_type !== "linux") {
          return yield* new CuaGatewayError({ message: `Expected the CUA gateway on Linux, received ${serverStatus.os_type}.` });
        }
        const commandManifest = manifest.commands;
        const missing = REQUIRED_CUA_COMMANDS.filter((name) => !(name in commandManifest));
        if (missing.length > 0) {
          return yield* new CuaGatewayError({ message: `CUA gateway is missing required commands: ${missing.join(", ")}.` });
        }
        yield* Ref.set(commandNames, new Set(Object.keys(commandManifest)));
        if (version.package !== CUA_GATEWAY_PACKAGE) {
          const received = Predicate.isString(version.package) ? version.package : "unknown";
          return yield* new CuaGatewayError({ message: `Expected ${CUA_GATEWAY_PACKAGE}, received ${received}.` });
        }
        if (Option.isNone(Schema.decodeUnknownOption(ScreenSize)(screen))) {
          return yield* new CuaGatewayError({ message: "CUA gateway could not read the sandbox desktop size." });
        }
        const backend = "get_desktop_state" in commandManifest ? "cua-driver" as const : "native" as const;
        let cursor = cursorStatus(backend, commandManifest);
        if (cursor.available) {
          const state = yield* Effect.result(command("get_agent_cursor_state"));
          cursor = Result.isSuccess(state)
            ? cursorStatus(backend, commandManifest, state.success)
            : { ...cursor, error: state.failure.message };
        }
        return { ...serverStatus, backend, cursor } satisfies CuaServerStatus;
      }).pipe(Effect.withSpan("CuaClient.inspect"));

      const pointer = (mode: "native" | "overlay") =>
        Effect.flatMap(session, (current) =>
          Effect.flatMap(handleId(current.sandbox), (id) =>
            Cache.get(pointers, new Keyed(`${id}:${mode}`, { session: current, mode }))));

      const useSafePointer = Effect.fnUntraced(function* (status: CuaServerStatus) {
        if (isLabelSafeCursor(status)) {
          yield* pointer(status.cursor?.enabled ? "overlay" : "native");
          return status;
        }

        let safeStatus = status;
        const cursor = status.cursor;
        if (status.backend === "cua-driver" && cursor?.enabled && cursor.capabilities.includes("set_agent_cursor_enabled")) {
          yield* command("set_agent_cursor_enabled", { enabled: false }).pipe(
            Effect.mapError((error) => new CuaGatewayError({
              message: `Could not disable the labeled legacy cursor: ${error.message}`,
              cause: error,
            })),
          );
          safeStatus = {
            ...status,
            cursor: {
              ...cursor,
              enabled: false,
              reason: "The labeled legacy cursor was disabled; the native sandbox pointer is active.",
            },
          };
        } else if (status.backend === "cua-driver" && cursor?.enabled) {
          return yield* new CuaGatewayError({
            message: "CUA Driver has a visible cursor but cannot prove it is unlabeled or disable it safely.",
          });
        }

        yield* pointer("native");
        return safeStatus;
      });

      const rememberReady = (status: CuaServerStatus) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Ref.set(readyStatus, Option.some({ status, expiresAt: now + CUA_READY_CACHE_MS })).pipe(Effect.as(status)));

      const ensureReady = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const cached = yield* Ref.get(readyStatus);
        if (Option.isSome(cached) && now < cached.value.expiresAt) return cached.value.status;

        // The gateway is installed in the AutoPR snapshot and started lazily. The
        // fallback bootstrap keeps existing sandboxes usable until that snapshot
        // has been rebuilt and rolled out.
        const initial = yield* Effect.result(inspect);
        const initialStatus = Result.isSuccess(initial) ? initial.success : undefined;
        let initialError = Result.isFailure(initial) ? initial.failure : undefined;
        if (initialStatus && isLabelSafeCursor(initialStatus)) {
          // A safe cursor whose pointer setup fails still gets the launcher's recovery.
          const safe = yield* Effect.result(useSafePointer(initialStatus));
          if (Result.isSuccess(safe)) return yield* rememberReady(safe.success);
          initialError = safe.failure;
        }

        const recovery = yield* beginRecovery(yield* session);
        if (recovery) {
          // A healthy native or labeled legacy server is still degraded on an
          // implicit-session-capable image. Let the image launcher replace it before the next
          // action, especially before the sandbox starts recording.
          const recovered = yield* Effect.result(Fiber.join(recovery));
          if (Result.isFailure(recovered)) {
            if (!initialStatus) return yield* recovered.failure;
            const safe = yield* useSafePointer(initialStatus);
            const failure = errorMessage(recovered.failure);
            return yield* rememberReady({
              ...safe,
              cursor: safe.cursor && {
                ...safe.cursor,
                recoveryAttempted: true,
                error: safe.cursor.error
                  ? `${safe.cursor.error} Recovery failed: ${failure}`
                  : `CUA Driver cursor recovery failed: ${failure}`,
              },
            });
          }
        } else if (initialStatus) {
          return yield* rememberReady(yield* useSafePointer(initialStatus));
        }

        // Poll until the restarted gateway answers. An in-flight inspection may
        // finish past the deadline, but none starts after it, even on a late wake.
        const deadline = (yield* Clock.currentTimeMillis) + CUA_SERVER_READY_TIMEOUT_MS;
        let lastError: unknown;
        while ((yield* Clock.currentTimeMillis) < deadline) {
          const attempt = yield* Effect.result(Effect.flatMap(inspect, useSafePointer));
          if (Result.isSuccess(attempt)) {
            const recovered = attempt.success;
            return yield* rememberReady({
              ...recovered,
              cursor: recovered.cursor && { ...recovered.cursor, recoveryAttempted: recovery !== undefined },
            });
          }
          lastError = attempt.failure;
          yield* Effect.sleep(CUA_SERVER_READY_POLL_MS);
        }
        const initialDetail = initialError ? ` (initial inspection: ${initialError.message})` : "";
        return yield* new ComputerUseNotReadyError({
          message: `CUA gateway did not become ready: ${errorMessage(lastError ?? "readiness timeout")}${initialDetail}`,
        });
      }).pipe(Effect.withSpan("CuaClient.ensureReady"));

      return {
        command,
        supports: (name) => Effect.map(Ref.get(commandNames), (names) => names.has(name)),
        inspect,
        ensureReady,
      } satisfies CuaClient;
    });

    return CuaGateway.of({ client });
  }));

  static readonly layer = this.layerNoDeps.pipe(Layer.provide(FetchHttpClient.layer));
}
