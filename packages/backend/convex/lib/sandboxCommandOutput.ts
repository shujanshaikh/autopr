import type { SandboxCommandResult } from "@autopr/agent/sandbox";

/**
 * Sandbox SDK results, plus Daytona's `executeCommand` response
 * (`result`, `artifacts.stdout`), which web's passive git reads still pass in.
 */
type CommandOutput = Partial<Pick<SandboxCommandResult, "stdout" | "stderr" | "output">> & {
  result?: string;
  artifacts?: { stdout?: string };
};

const nonEmpty = (value: string | undefined) => (value ? value : undefined);

/**
 * A command's stdout. Providers report it under different aliases; pick one
 * instead of concatenating them, which would corrupt machine-readable Git
 * values such as branch names and commit SHAs. Interleaved `output` is the
 * last resort.
 */
export function sandboxCommandStdout(result: CommandOutput) {
  return nonEmpty(result.stdout) ?? nonEmpty(result.result) ?? nonEmpty(result.artifacts?.stdout)
    ?? nonEmpty(result.output);
}

export function sandboxCommandOutput(result: CommandOutput) {
  const stdout = sandboxCommandStdout(result);
  const stderr = nonEmpty(result.stderr);

  if (!stdout) return stderr ?? "";
  if (!stderr || stdout.trim() === stderr.trim()) return stdout;
  return `${stdout}\n${stderr}`;
}

export function sandboxCommandText(result: CommandOutput) {
  return sandboxCommandOutput(result).trim();
}

const TERMINAL_PORT_MARKER = /^AUTOPR_TERMINAL_PORT=(\d+)\r?$/gm;

/**
 * The launcher prints this marker only after ttyd answers its loopback health
 * check. E2B can omit the parent shell's exit code for this detached process,
 * so the marker is the provider-independent readiness result.
 */
export function readyTerminalPort(result: CommandOutput, requestedPort: number) {
  const stdout = sandboxCommandStdout(result);
  if (!stdout) return undefined;

  for (const match of stdout.matchAll(TERMINAL_PORT_MARKER)) {
    if (Number(match[1]) === requestedPort) return requestedPort;
  }

  return undefined;
}
