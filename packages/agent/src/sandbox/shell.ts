export const COMMAND_TIMEOUT_EXIT_CODE = 124;

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function bashCommand(command: string, user?: string): string {
  return `${user ? `runuser -u ${user} -- ` : ""}bash -lc ${shellQuote(command)}`;
}
