"use node";

import {
  loadSandboxEnv,
  runSandboxCommand,
  SANDBOX_HOME,
  type SandboxError,
  Sandboxes,
  type SandboxStreamSurface,
  shellQuote,
  unloadSandboxEnv,
} from "@autopr/agent/sandbox";
import { Context, Effect, Layer, Schema } from "effect";

import type { ActionContext } from "./action";
import { type ClientError, type ConvexFailure, errorMessage } from "./errors";
import type { ProjectSandbox } from "./projectSandbox";
import { sandboxCommandText } from "./sandboxCommandOutput";

const TERMINAL_PORT = 7_681;
const TERMINAL_START_TIMEOUT_SECONDS = 60;
const TERMINAL_IDLE_RESTART_SECONDS = 60;
const TTYD_VERSION = "1.7.7";
const TTYD_SHA256 = {
  aarch64: "b38acadd89d1d396a0f5649aa52c539edbad07f4bc7348b27b4f4b7219dd4165",
  x86_64: "8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55",
} as const;

export interface DesktopPreview {
  url: string;
}

export interface TerminalPreview {
  websocketUrl: string;
}

export class PreviewError extends Schema.TaggedError<PreviewError>()("PreviewError", {
  message: Schema.String,
}) {}

export type PreviewFailure = ClientError | ConvexFailure | SandboxError | PreviewError;

const terminalShell = `cd -- "$1" 2>/dev/null || cd ~; ${loadSandboxEnv}; exec bash -l`;

export const terminalCommand = `${unloadSandboxEnv}
set -eu
ttyd_path="$(command -v ttyd || true)"
if [ -z "$ttyd_path" ]; then
  architecture="$(uname -m)"
  case "$architecture" in
    aarch64|x86_64) ;;
    *) printf 'Unsupported ttyd architecture: %s\\n' "$architecture" >&2; exit 1 ;;
  esac
  ttyd_path="${SANDBOX_HOME}/.local/bin/ttyd"
  if [ ! -x "$ttyd_path" ]; then
    mkdir -p "${SANDBOX_HOME}/.local/bin"
    ttyd_download="$(mktemp "${SANDBOX_HOME}/.local/bin/.ttyd.XXXXXX")"
    trap 'rm -f "$ttyd_download"' EXIT
    curl -fsSL "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/ttyd.$architecture" -o "$ttyd_download"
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
mkdir -p "${SANDBOX_HOME}/.autopr"
exec 9>"${SANDBOX_HOME}/.autopr/terminal.lock"
flock 9
ttyd_pid_file="${SANDBOX_HOME}/.autopr/terminal.pid"
if curl --silent --noproxy '*' --output /dev/null --max-time 1 "http://127.0.0.1:${TERMINAL_PORT}/"; then
  ttyd_pid="$(cat "$ttyd_pid_file" 2>/dev/null || true)"
  if [ -n "$ttyd_pid" ] && ! tr '\\0' ' ' < "/proc/$ttyd_pid/cmdline" 2>/dev/null | grep -qF autopr-terminal; then ttyd_pid=""; fi
  ttyd_age="$(ps -o etimes= -p "\${ttyd_pid:-0}" 2>/dev/null | tr -d ' ' || true)"
  if [ -n "$ttyd_age" ] && { ss -Htn state established '( sport = :${TERMINAL_PORT} )' | grep -q . \\
    || [ "$ttyd_age" -lt ${TERMINAL_IDLE_RESTART_SECONDS} ]; }; then exit 0; fi
  if [ -n "$ttyd_pid" ]; then kill "$ttyd_pid" || true; fi
  for _ in $(seq 1 20); do
    curl --silent --noproxy '*' --output /dev/null --max-time 1 "http://127.0.0.1:${TERMINAL_PORT}/" || break
    sleep 0.1
  done
  if curl --silent --noproxy '*' --output /dev/null --max-time 1 "http://127.0.0.1:${TERMINAL_PORT}/"; then
    echo "Port ${TERMINAL_PORT} is in use by another process." >&2
    exit 1
  fi
fi
if ! host hide ${TERMINAL_PORT} >/dev/null 2>&1; then echo "Could not revoke the previous terminal link." >&2; exit 1; fi
setsid env -i HOME=${SANDBOX_HOME} USER="$(id -un)" LOGNAME="$(id -un)" SHELL=/bin/bash LANG=C.UTF-8 \\
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \\
  "$ttyd_path" --port ${TERMINAL_PORT} --interface lo --writable --url-arg --exit-no-conn \\
  bash -c ${shellQuote(terminalShell)} autopr-terminal </dev/null >/tmp/autopr-terminal.log 2>&1 9>&- &
ttyd_pid="$!"
printf '%s' "$ttyd_pid" > "$ttyd_pid_file"
for _ in $(seq 1 50); do
  kill -0 "$ttyd_pid" 2>/dev/null || break
  if curl --silent --noproxy '*' --output /dev/null --max-time 1 "http://127.0.0.1:${TERMINAL_PORT}/"; then exit 0; fi
  sleep 0.1
done
cat /tmp/autopr-terminal.log >&2 || true
exit 1`;

export function terminalWebsocketUrl(hostedUrl: string, workDir: string) {
  const url = new URL(hostedUrl);
  url.protocol = "wss:";
  url.pathname = "/ws";
  url.hash = "";
  url.searchParams.set("arg", workDir);
  return url.toString();
}

export class SandboxPreviews extends Context.Service<SandboxPreviews, {
  stream(project: ProjectSandbox, surface: SandboxStreamSurface): Effect.Effect<DesktopPreview, PreviewFailure, ActionContext>;
  terminal(project: ProjectSandbox, workDir: string): Effect.Effect<TerminalPreview, PreviewFailure, ActionContext>;
  refreshActivity(project: ProjectSandbox): Effect.Effect<void, PreviewFailure, ActionContext>;
}>()("@autopr/backend/SandboxPreviews") {
  static readonly layer: Layer.Layer<SandboxPreviews, never, Sandboxes> = Layer.effect(SandboxPreviews, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;

    const stream = Effect.fn("SandboxPreviews.stream")(function* (project: ProjectSandbox, surface: SandboxStreamSurface) {
      yield* sandboxes.start(project.sandboxId);
      return { url: yield* sandboxes.streamUrl(project.sandboxId, surface) } satisfies DesktopPreview;
    });

    const terminal = Effect.fn("SandboxPreviews.terminal")(function* (project: ProjectSandbox, workDir: string) {
      const sandbox = yield* sandboxes.start(project.sandboxId);
      const sdk = yield* sandbox.attach;
      const started = yield* runSandboxCommand({ sandbox, sdk, workDir: SANDBOX_HOME }, terminalCommand, {
        timeoutSeconds: TERMINAL_START_TIMEOUT_SECONDS,
      });
      if (started.exitCode !== 0) {
        return yield* new PreviewError({ message: sandboxCommandText(started) || "Could not start the terminal." });
      }
      const hosted = yield* sandboxes.hostPort(project.sandboxId, TERMINAL_PORT);
      return yield* Effect.try({
        try: (): TerminalPreview => ({ websocketUrl: terminalWebsocketUrl(hosted, workDir) }),
        catch: (cause) => new PreviewError({ message: errorMessage(cause) }),
      });
    });

    const refreshActivity = Effect.fn("SandboxPreviews.refreshActivity")(function* (project: ProjectSandbox) {
      yield* sandboxes.start(project.sandboxId);
    });

    return SandboxPreviews.of({ stream, terminal, refreshActivity });
  }));
}
