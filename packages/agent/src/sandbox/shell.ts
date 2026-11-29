import { SANDBOX_HOME } from "./repo-path";

export const COMMAND_TIMEOUT_EXIT_CODE = 124;

export const SANDBOX_ENV_FILE = `${SANDBOX_HOME}/.autopr/env`;

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export const loadSandboxEnv = `if [ -r ${SANDBOX_ENV_FILE} ]; then . ${SANDBOX_ENV_FILE}; fi`;

export const unloadSandboxEnv = [
  `if [ -r ${SANDBOX_ENV_FILE} ]; then`,
  "  while IFS= read -r autopr_line; do",
  '    case "$autopr_line" in "export "*=*) autopr_name="${autopr_line#export }"; unset "${autopr_name%%=*}" 2>/dev/null || true ;; esac',
  `  done < ${SANDBOX_ENV_FILE}`,
  "fi",
].join("\n");

export function bashCommand(command: string): string {
  return `bash -lc ${shellQuote(`${loadSandboxEnv}\n${command}`)}`;
}
