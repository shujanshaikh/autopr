import {
  getSandboxContext,
  type SandboxSessionOptions,
} from "./index";
import { COMMAND_TIMEOUT_EXIT_CODE, shellQuote } from "./shell";

export interface SandboxCommandResult {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  output?: string;
  timedOut?: boolean;
  timeout?: number;
}

function normalizeCommandTimeout(timeout: number | undefined): number | undefined {
  if (timeout === undefined) {
    return undefined;
  }

  if (!Number.isFinite(timeout) || timeout < 1) {
    throw new Error(`Invalid command timeout: ${timeout}`);
  }

  return Math.ceil(timeout);
}

export function prependEnvExports(command: string, env?: Record<string, string>): string {
  if (!env || Object.keys(env).length === 0) {
    return command;
  }

  const validKeyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
  const exportStatements = Object.entries(env).map(([key, value]) => {
    if (!validKeyPattern.test(key)) {
      throw new Error(`Invalid environment variable name: ${key}`);
    }

    return `export ${key}=${shellQuote(value)}`;
  });

  return `${exportStatements.join("; ")}; ${command}`;
}

export async function executeSandboxCommand(
  command: string,
  options: {
    cwd?: string;
    timeout?: number;
    env?: Record<string, string>;
    sandboxOptions?: SandboxSessionOptions;
  } = {},
): Promise<SandboxCommandResult> {
  const { sandbox, workDir } = await getSandboxContext(options.sandboxOptions);
  const requestedTimeout = normalizeCommandTimeout(options.timeout);

  // The SDK applies its CI/TERM defaults after `env`; shell exports keep caller overrides.
  const result = await sandbox.run(prependEnvExports(command, options.env), {
    cwd: options.cwd ?? workDir,
    timeoutMs: requestedTimeout === undefined ? undefined : requestedTimeout * 1_000,
    // File reads and diffs bound their output at the source; preserve their byte budgets.
    maxOutputBytes: 16 * 1024 * 1024,
  });
  return {
    exitCode: result.timedOut ? COMMAND_TIMEOUT_EXIT_CODE : result.exitCode ?? undefined,
    stdout: result.stdout,
    stderr: result.stderr,
    output: result.output,
    timedOut: result.timedOut,
    timeout: requestedTimeout,
  };
}
