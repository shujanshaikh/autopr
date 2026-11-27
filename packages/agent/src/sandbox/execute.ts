import { Effect } from "effect";

import { SandboxError, SandboxRefused } from "./errors";
import type { SandboxSession } from "./handle";
import { sdkCall } from "./sdk-attach";
import { COMMAND_TIMEOUT_EXIT_CODE, shellQuote } from "./shell";

export interface SandboxCommandResult {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  output?: string;
  timedOut?: boolean;
  timeout?: number;
}

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `command` with `env` exported first, or undefined when a name is not a shell variable name. */
export function prependEnvExports(command: string, env?: Record<string, string>): string | undefined {
  const entries = Object.entries(env ?? {});
  if (entries.length === 0) return command;
  if (entries.some(([key]) => !ENV_NAME_PATTERN.test(key))) return undefined;
  return `${entries.map(([key, value]) => `export ${key}=${shellQuote(value)}`).join("; ")}; ${command}`;
}

/**
 * Runs `command` in the session's sandbox, from its working directory unless
 * `cwd` says otherwise. A timed-out command exits 124 with its partial output.
 */
export const runSandboxCommand = Effect.fnUntraced(function* (
  session: SandboxSession,
  command: string,
  options: { cwd?: string; timeoutSeconds?: number; env?: Record<string, string> } = {},
) {
  const refuse = (message: string) =>
    new SandboxError({ provider: session.provider, sandboxId: session.sandbox.id, reason: new SandboxRefused({ message }) });
  const timeout = options.timeoutSeconds;
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 1)) {
    return yield* refuse(`Invalid command timeout: ${timeout}`);
  }
  const requestedTimeout = timeout === undefined ? undefined : Math.ceil(timeout);
  const prepared = prependEnvExports(command, options.env);
  if (prepared === undefined) {
    const invalid = Object.keys(options.env ?? {}).find((key) => !ENV_NAME_PATTERN.test(key));
    return yield* refuse(`Invalid environment variable name: ${invalid}`);
  }

  // The SDK applies its CI/TERM defaults after `env`; shell exports keep caller overrides.
  const result = yield* sdkCall(session.provider, session.sandbox.id, () => session.sdk.run(prepared, {
    cwd: options.cwd ?? session.workDir,
    timeoutMs: requestedTimeout === undefined ? undefined : requestedTimeout * 1_000,
    // File reads and diffs bound their output at the source; preserve their byte budgets.
    maxOutputBytes: 16 * 1024 * 1024,
  }));
  return {
    exitCode: result.timedOut ? COMMAND_TIMEOUT_EXIT_CODE : result.exitCode ?? undefined,
    stdout: result.stdout,
    stderr: result.stderr,
    output: result.output,
    timedOut: result.timedOut,
    timeout: requestedTimeout,
  } satisfies SandboxCommandResult;
});
