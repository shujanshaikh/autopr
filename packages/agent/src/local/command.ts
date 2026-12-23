import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:os";
import type { Writable } from "node:stream";

import { KeptOutput } from "./kept-output";
import type { LocalHost } from "./host";

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_OUTPUT_BYTES = 1_048_576;
const PIPES_CLOSE_WITHIN_MS = 1_000;
const QUIET = { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
const ALWAYS = { CI: "1", PAGER: "cat", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", TERM: "dumb", NO_COLOR: "1" };
const DIES_WITH_PARENT = '(read -r <&3 || kill -KILL -- -$$) >/dev/null 2>&1 & exec 3<&-; exec "$0" -c "$1"';

export interface CommandOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly stdin?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface CommandResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: string;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly cwd: string;
  readonly command: string;
}

export function startShell(host: LocalHost, command: string, options: Pick<CommandOptions, "cwd" | "env">) {
  const windows = host.platform === "win32";
  const child: ChildProcess = spawn(host.bash, windows ? ["-c", command] : ["-c", DIES_WITH_PARENT, host.bash, command], {
    cwd: options.cwd,
    env: { ...QUIET, ...host.env, ...ALWAYS, ...options.env },
    detached: !windows,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe", ...(windows ? [] : ["pipe" as const])],
  });
  child.stdin?.on("error", () => {});
  const leash = child.stdio[3] as Writable | undefined;
  leash?.on("error", () => {});
  let holding = 3;
  const release = () => {
    holding -= 1;
    if (holding === 0) leash?.end("done\n");
  };
  child.once("exit", release);
  child.stdout?.once("close", release);
  child.stderr?.once("close", release);
  return child;
}

export function killTree(host: LocalHost, child: ChildProcess, signal: NodeJS.Signals = "SIGKILL") {
  const { pid } = child;
  if (!pid) return;
  if (host.platform === "win32") {
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    child.kill(signal);
  }
}

export function runCommand(host: LocalHost, command: string, options: CommandOptions): Promise<CommandResult> {
  const startedAt = Date.now();
  const limit = options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES;
  const kept = { stdout: new KeptOutput(limit), stderr: new KeptOutput(limit), output: new KeptOutput(limit) };
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(options.signal.reason);
    const child = startShell(host, command, options);
    let timedOut = false;
    let settled = false;
    let closing: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      killTree(host, child);
      closing ??= setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null, "SIGKILL");
      }, PIPES_CLOSE_WITHIN_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const settle = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      clearTimeout(closing);
      options.signal?.removeEventListener("abort", stop);
      return true;
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (!settle()) return;
      if (options.signal?.aborted) return reject(options.signal.reason);
      const exitCode = timedOut ? null : code ?? (signal ? 128 + constants.signals[signal] : null);
      resolve({
        ok: exitCode === 0,
        exitCode,
        stdout: kept.stdout.text(),
        stderr: kept.stderr.text(),
        output: kept.output.text(),
        durationMs: Date.now() - startedAt,
        truncated: kept.output.truncated,
        timedOut,
        cwd: options.cwd,
        command,
      });
    };
    for (const name of ["stdout", "stderr"] as const) {
      child[name]?.on("data", (chunk: Buffer) => {
        kept[name].add(chunk);
        kept.output.add(chunk);
      });
    }
    options.signal?.addEventListener("abort", stop, { once: true });
    child.on("error", (error) => {
      if (settle()) reject(error);
    });
    child.on("close", finish);
    child.stdin?.end(options.stdin ?? "");
  });
}
