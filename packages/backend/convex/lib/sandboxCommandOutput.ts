import type { SandboxCommandResult } from "@autopr/agent/sandbox";

type CommandOutput = Partial<Pick<SandboxCommandResult, "stdout" | "stderr" | "output">>;

const nonEmpty = (value: string | undefined) => (value ? value : undefined);

export function sandboxCommandStdout(result: CommandOutput) {
  return nonEmpty(result.stdout) ?? nonEmpty(result.output);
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

export function readyTerminalPort(result: CommandOutput, requestedPort: number) {
  const stdout = sandboxCommandStdout(result);
  if (!stdout) return undefined;

  for (const match of stdout.matchAll(TERMINAL_PORT_MARKER)) {
    if (Number(match[1]) === requestedPort) return requestedPort;
  }

  return undefined;
}
