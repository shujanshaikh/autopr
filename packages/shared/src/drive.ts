export const DRIVE_SCOPES = ["personal", "project"] as const;
export type DriveScope = (typeof DRIVE_SCOPES)[number];

export const DRIVE_SANDBOX_DIR = ".autopr/drive";
export const DRIVE_INSTRUCTIONS_FILE = "AGENTS.md";

export function driveSandboxDir(scope: DriveScope) {
  return `${DRIVE_SANDBOX_DIR}/${scope}`;
}

export function formatDriveBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
