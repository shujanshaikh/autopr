/** The exit code `timeout(1)` uses; Autopr reports a timed-out command with it. */
export const COMMAND_TIMEOUT_EXIT_CODE = 124;

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Runs `command` in a login Bash, optionally as `user`. Sandbox SDK runs `sh`,
 * and Autopr's commands use Bash syntax.
 */
export function bashCommand(command: string, user?: string): string {
  return `${user ? `runuser -u ${user} -- ` : ""}bash -lc ${shellQuote(command)}`;
}
