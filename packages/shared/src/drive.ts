export const DRIVE_SCOPES = ["personal", "project", "pilot"] as const;
export type DriveScope = (typeof DRIVE_SCOPES)[number];
export const BASE_DRIVE_SCOPES = ["personal", "project"] satisfies DriveScope[];

export const DRIVE_SANDBOX_DIR = ".autopr/drive";
export const DRIVE_INSTRUCTIONS_FILE = "AGENTS.md";

export function pilotDriveId(pilotThreadId: string) {
  return `pilot:${pilotThreadId}`;
}

export function driveSandboxRoot(threadId: string) {
  return `${DRIVE_SANDBOX_DIR}/${threadId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

export function driveSandboxDir(root: string, scope: DriveScope) {
  return `${root}/${scope}`;
}

export function formatDriveBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
