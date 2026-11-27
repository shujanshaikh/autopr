"use node";

import {
  ComputerUse,
  type ComputerUseNotReadyError,
  NOVNC_SERVER_PORT,
  runSandboxCommand,
  SandboxError,
  Sandboxes,
  shellQuote,
  type SandboxDesktop,
  type SandboxHandle,
  type SandboxSession,
} from "@autopr/agent/sandbox";
import { Cache, Context, Duration, Effect, Layer, Option, Random, Schedule, Schema } from "effect";
import { HttpClient } from "effect/http";

import type { ActionContext } from "./action";
import { ClientError, type ConvexFailure, errorMessage } from "./errors";
import { type PreviewRouteUnreachable, previewWebsocketUrl, waitForPreviewRoute } from "./daytonaPreview";
import { Keyed } from "./keyed";
import { type ProjectSandbox, requireNativeProvider, syncE2BUsage } from "./projectSandbox";
import { readyTerminalPort, sandboxCommandText } from "./sandboxCommandOutput";

const DESKTOP_PREVIEW_EXPIRES_SECONDS = 60 * 60;
const DESKTOP_READY_TIMEOUT_MS = 20_000;
const TERMINAL_PREVIEW_EXPIRES_SECONDS = 10 * 60;
const TERMINAL_PROCESS_TIMEOUT_MINUTES = 10;
const TERMINAL_START_TIMEOUT_SECONDS = 20;
const TERMINAL_PORT_MIN = 30_000;
const TERMINAL_PORT_SPAN = 10_000;
const TERMINAL_PORT_ATTEMPTS = 5;
const TERMINAL_PORT_IN_USE_EXIT_CODE = 42;
// Fallback download for sandboxes whose snapshot lacks ttyd. Keep in sync with
// TTYD_VERSION and the checksums in infra/daytona/autopr/Dockerfile.
const TTYD_VERSION = "1.7.7";
const TTYD_SHA256 = {
  aarch64: "b38acadd89d1d396a0f5649aa52c539edbad07f4bc7348b27b4f4b7219dd4165",
  x86_64: "8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55",
} as const;
const DAYTONA_READY_POLL = Duration.seconds(2);
const DAYTONA_READY_TIMEOUT = Duration.seconds(30);
const CACHE_CAPACITY = 1_024;

export interface PreviewResult {
  url: string;
  websocketUrl: string;
  port: number;
  expiresInSeconds: number;
}

/** A preview could not be opened: no terminal started, or the provider's URL is unusable. */
export class PreviewError extends Schema.TaggedError<PreviewError>()("PreviewError", {
  message: Schema.String,
}) {}

export type PreviewFailure =
  | ClientError
  | ConvexFailure
  | SandboxError
  | ComputerUseNotReadyError
  | PreviewRouteUnreachable
  | PreviewError;

/**
 * While Daytona brings a sandbox's network up it fails with these messages,
 * which are its only signal; retrying shortly succeeds.
 */
const DAYTONA_WARMING_UP_MESSAGES = [
  "failed to resolve container ip",
  "no ip address found",
  "is the sandbox started",
];

const isDaytonaWarmingUp = (error: PreviewFailure) =>
  (error instanceof SandboxError && error.reason._tag === "SandboxStateChangeInProgress")
  || DAYTONA_WARMING_UP_MESSAGES.some((message) => error.message.toLowerCase().includes(message));

function terminalCommand(port: number, workDir: string, loopbackOnly: boolean) {
  return `set -eu
test -d ${shellQuote(workDir)}
command -v timeout >/dev/null
ttyd_path="$(command -v ttyd || true)"
if [ -z "$ttyd_path" ]; then
  architecture="$(uname -m)"
  case "$architecture" in
    aarch64|x86_64) ;;
    *) printf 'Unsupported ttyd architecture: %s\\n' "$architecture" >&2; exit 1 ;;
  esac
  ttyd_path="$HOME/.local/bin/ttyd"
  if [ ! -x "$ttyd_path" ]; then
    mkdir -p "$HOME/.local/bin"
    ttyd_download="$(mktemp "$HOME/.local/bin/.ttyd.XXXXXX")"
    trap 'rm -f "$ttyd_download"' EXIT
    curl -fsSL \\
      "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/ttyd.$architecture" \\
      -o "$ttyd_download"
    case "$architecture" in
      aarch64) ttyd_checksum=${TTYD_SHA256.aarch64} ;;
      x86_64) ttyd_checksum=${TTYD_SHA256.x86_64} ;;
    esac
    printf '%s  %s\\n' "$ttyd_checksum" "$ttyd_download" | sha256sum -c - >/dev/null
    chmod 0755 "$ttyd_download"
    mv "$ttyd_download" "$ttyd_path"
    trap - EXIT
  fi
fi
shell_path="\${SHELL:-}"
if [ -z "$shell_path" ] || [ ! -x "$shell_path" ]; then
  shell_path="$(command -v bash || command -v sh)"
fi
if curl --silent --output /dev/null --max-time 1 "http://127.0.0.1:${port}/"; then
  exit ${TERMINAL_PORT_IN_USE_EXIT_CODE}
fi
terminal_log="/tmp/autopr-terminal-${port}.log"
nohup timeout ${TERMINAL_PROCESS_TIMEOUT_MINUTES}m "$ttyd_path" \\
  --port ${port} \\
${loopbackOnly ? "  --interface lo \\\n" : ""}  --writable \\
  --once \\
  --cwd ${shellQuote(workDir)} \\
  "$shell_path" -l \\
  </dev/null >"$terminal_log" 2>&1 &
terminal_pid=$!
for readiness_attempt in $(seq 1 50); do
  if curl --silent --output /dev/null --max-time 1 "http://127.0.0.1:${port}/"; then
    printf 'AUTOPR_TERMINAL_PORT=%s\\n' ${port}
    exit 0
  fi
  if ! kill -0 "$terminal_pid" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done
kill "$terminal_pid" >/dev/null 2>&1 || true
cat "$terminal_log" >&2 || true
exit 1`;
}

/** Starts ttyd on a free random port in `workDir`, trying a few ports before giving up. */
const startIsolatedTerminal = Effect.fnUntraced(function* (
  session: SandboxSession,
  workDir: string,
  loopbackOnly: boolean,
) {
  let lastError: PreviewError | undefined;
  for (let attempt = 0; attempt < TERMINAL_PORT_ATTEMPTS; attempt += 1) {
    const port = yield* Random.nextIntBetween(TERMINAL_PORT_MIN, TERMINAL_PORT_MIN + TERMINAL_PORT_SPAN, { halfOpen: true });
    const result = yield* runSandboxCommand(session, terminalCommand(port, workDir, loopbackOnly), {
      cwd: "/",
      timeoutSeconds: TERMINAL_START_TIMEOUT_SECONDS,
    });
    const readyPort = readyTerminalPort(result, port);
    if (readyPort !== undefined) return readyPort;
    if (result.exitCode !== TERMINAL_PORT_IN_USE_EXIT_CODE) {
      lastError = new PreviewError({ message: sandboxCommandText(result) || "Could not start the isolated terminal." });
    }
  }
  return yield* (lastError ?? new PreviewError({ message: "Could not allocate an isolated terminal port." }));
});

/** A signed preview of `port`, served over HTTPS, with its WebSocket at `websocketRoute`. */
const signedPreview = Effect.fnUntraced(function* (
  desktop: SandboxDesktop,
  port: number,
  expiresInSeconds: number,
  websocketRoute: string,
) {
  const signed = yield* desktop.previewUrl(port, expiresInSeconds);
  return yield* Effect.try({
    try: (): PreviewResult => {
      const parsed = new URL(signed);
      if (parsed.protocol === "http:") parsed.protocol = "https:";
      const url = parsed.toString().replace(/\/$/, "");
      return { url, websocketUrl: previewWebsocketUrl(url, websocketRoute), port, expiresInSeconds };
    },
    catch: (cause) => new PreviewError({ message: errorMessage(cause) }),
  });
});

/**
 * Desktop and terminal previews of a project's Daytona or E2B sandbox.
 * Concurrent desktop opens of one sandbox share one open.
 */
export class SandboxPreviews extends Context.Service<SandboxPreviews, {
  /** Opens the desktop's noVNC preview. `recoverStream` restarts a stuck VNC stream first. */
  desktop(project: ProjectSandbox, options: { recoverStream: boolean }): Effect.Effect<PreviewResult, PreviewFailure, ActionContext>;
  /** Starts a one-shot terminal in `workDir` and opens its preview. */
  terminal(project: ProjectSandbox, workDir: string): Effect.Effect<PreviewResult, PreviewFailure, ActionContext>;
  /** Restarts the sandbox's inactivity timer. */
  refreshActivity(project: ProjectSandbox): Effect.Effect<void, PreviewFailure, ActionContext>;
}>()("@autopr/backend/SandboxPreviews") {
  static readonly layer: Layer.Layer<SandboxPreviews, never, Sandboxes | ComputerUse | HttpClient.HttpClient> =
    Layer.effect(SandboxPreviews, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;
    const computerUse = yield* ComputerUse;
    const httpClient = yield* HttpClient.HttpClient;

    const connect = (project: ProjectSandbox) =>
      sandboxes.connect({ provider: project.sandboxProvider, sandboxId: project.sandboxId }).pipe(
        Effect.map(({ sandbox, sdk }): SandboxSession => ({
          provider: project.sandboxProvider,
          sandbox,
          sdk,
          workDir: "/",
        })),
      );

    /**
     * Runs `operation` on the started sandbox's desktop. Daytona retries while
     * the sandbox's network finishes coming up.
     */
    const withDesktop = <A>(
      project: ProjectSandbox,
      feature: string,
      operation: (handle: SandboxHandle, desktop: SandboxDesktop) => Effect.Effect<A, PreviewFailure, ActionContext>,
    ) => Effect.gen(function* () {
      yield* requireNativeProvider(project.sandboxProvider, feature);
      const attempt = Effect.gen(function* () {
        const handle = yield* sandboxes.start({ provider: project.sandboxProvider, sandboxId: project.sandboxId });
        yield* syncE2BUsage(project, true);
        if (!handle.desktop) return yield* new ClientError({ code: "SANDBOX_FEATURE_UNAVAILABLE" });
        return yield* operation(handle, handle.desktop);
      });
      if (project.sandboxProvider !== "daytona") return yield* attempt;
      return yield* attempt.pipe(Effect.retry({
        schedule: Schedule.spaced(DAYTONA_READY_POLL).pipe(Schedule.upTo({ duration: DAYTONA_READY_TIMEOUT })),
        while: isDaytonaWarmingUp,
      }));
    });

    const openDesktop = (project: ProjectSandbox, recoverStream: boolean) =>
      withDesktop(project, "the desktop", Effect.fnUntraced(function* (_, desktop) {
        yield* desktop.refreshActivity;
        const key = `${project.sandboxProvider}:${project.sandboxId}`;
        if (recoverStream) {
          const session = yield* connect(project);
          yield* computerUse.recoverStream(key, desktop.computerUse, {
            timeoutMs: DESKTOP_READY_TIMEOUT_MS,
            probePort: (port) =>
              runSandboxCommand(session, `nc -z -w 1 127.0.0.1 ${port}`, { timeoutSeconds: 5 }).pipe(
                Effect.map((result) => result.exitCode === 0),
              ),
          });
        } else {
          yield* computerUse.ensureReady(key, desktop.computerUse, { cacheMs: 0, timeoutMs: DESKTOP_READY_TIMEOUT_MS });
        }

        const preview = yield* signedPreview(desktop, NOVNC_SERVER_PORT, DESKTOP_PREVIEW_EXPIRES_SECONDS, "/websockify");
        yield* waitForPreviewRoute(preview.url).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
        return preview;
      }));

    // Entries live only while an open is in flight, so concurrent callers share it.
    const opens = yield* Cache.makeWith(
      ({ payload }: Keyed<ProjectSandbox>) => openDesktop(payload, false),
      { capacity: CACHE_CAPACITY, timeToLive: () => Duration.zero, requireServicesAt: "lookup" },
    );
    // A recovery runs after an in-flight open rather than racing it.
    const recoveries = yield* Cache.makeWith(
      (key: Keyed<ProjectSandbox>) =>
        Cache.getOption(opens, key).pipe(Effect.ignore, Effect.andThen(openDesktop(key.payload, true))),
      { capacity: CACHE_CAPACITY, timeToLive: () => Duration.zero, requireServicesAt: "lookup" },
    );

    const desktop = Effect.fn("SandboxPreviews.desktop")(function* (
      project: ProjectSandbox,
      options: { recoverStream: boolean },
    ) {
      const key = new Keyed(project.sandboxId, project);
      if (options.recoverStream) return yield* Cache.get(recoveries, key);
      // An open joins one in flight, even while a recovery waits behind it,
      // else takes the preview of a recovery in flight.
      const opening = yield* Cache.getOption(opens, key);
      if (Option.isSome(opening)) return opening.value;
      const recovering = yield* Cache.getOption(recoveries, key);
      return Option.isSome(recovering) ? recovering.value : yield* Cache.get(opens, key);
    });

    const terminal = Effect.fn("SandboxPreviews.terminal")(function* (project: ProjectSandbox, workDir: string) {
      return yield* withDesktop(project, "terminal previews", Effect.fnUntraced(function* (_, desktop) {
        const session = yield* connect(project);
        const port = yield* startIsolatedTerminal(session, workDir, project.sandboxProvider === "e2b");
        return yield* signedPreview(desktop, port, TERMINAL_PREVIEW_EXPIRES_SECONDS, "/ws");
      }));
    });

    const refreshActivity = Effect.fn("SandboxPreviews.refreshActivity")(function* (project: ProjectSandbox) {
      yield* withDesktop(project, "the desktop", (_, desktop) => desktop.refreshActivity);
    });

    return SandboxPreviews.of({ desktop, terminal, refreshActivity });
  }));
}
