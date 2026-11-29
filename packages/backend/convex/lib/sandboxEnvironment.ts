export const MAX_ENV_IMPORT_COUNT = 50;
export const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function nextSandboxEnvironmentRevision(current: number | undefined, now: number) {
  return Math.max(now, (current ?? 0) + 1);
}
