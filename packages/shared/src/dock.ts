export const DOCK_PROTOCOL = 1;

export const DOCK_HEARTBEAT_MS = 30_000;
export const DOCK_OFFLINE_AFTER_MS = 90_000;
export const DOCK_CHUNK_BYTES = 512 * 1024;
export const DOCK_FILE_BYTES = 4 * 1024 * 1024;
export const DOCK_OFFLINE_WAIT_MS = 24 * 60 * 60_000;

export const PAIRING_CODE_LENGTH = 8;
export const PAIRING_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const PAIRING_TTL_MS = 10 * 60_000;
export const MAX_DEVICE_NAME_LENGTH = 60;

export const DOCK_PLATFORMS = ["darwin", "linux", "win32"] as const;
export type DockPlatform = (typeof DOCK_PLATFORMS)[number];

export interface DockRepository {
  readonly fullName: string;
  readonly path: string;
}

export interface DockMachine {
  readonly hostname: string;
  readonly platform: DockPlatform;
  readonly arch: string;
}

export const DOCK_ERROR_CODES = ["file_not_found", "not_a_worktree", "failed", "cancelled", "lost"] as const;
export type DockErrorCode = (typeof DOCK_ERROR_CODES)[number];

export interface DockError {
  readonly code: DockErrorCode;
  readonly message: string;
}

const SANDBOX_PREFIX = "dock:";

export function dockSandboxId(deviceId: string, threadId: string) {
  return `${SANDBOX_PREFIX}${deviceId}:${threadId}`;
}

export function parseDockSandboxId(sandboxId: string | undefined) {
  if (!sandboxId?.startsWith(SANDBOX_PREFIX)) return undefined;
  const [deviceId, threadId, ...rest] = sandboxId.slice(SANDBOX_PREFIX.length).split(":");
  return deviceId && threadId && rest.length === 0 ? { deviceId, threadId } : undefined;
}

export function isDockSandbox(sandboxId: string | undefined) {
  return sandboxId?.startsWith(SANDBOX_PREFIX) ?? false;
}

const PAIRING_CODE = new RegExp(`^[${PAIRING_CODE_ALPHABET}]{${PAIRING_CODE_LENGTH}}$`);

export function normalizePairingCode(input: string) {
  const code = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return PAIRING_CODE.test(code) ? code : undefined;
}

export function formatPairingCode(code: string) {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

const PLATFORM_LABELS: Record<DockPlatform, string> = { darwin: "macOS", linux: "Linux", win32: "Windows" };

export function dockPlatformLabel(platform: DockPlatform) {
  return PLATFORM_LABELS[platform];
}

export function splitChunks(bytes: Uint8Array, size = DOCK_CHUNK_BYTES): Uint8Array<ArrayBuffer>[] {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += size) chunks.push(bytes.slice(offset, offset + size));
  return chunks;
}

export function repositoryFullName(remoteUrl: string): string | undefined {
  const match = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|(?:[^@/]+@))?(?:ssh\.)?github\.com(?::\d+)?[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(remoteUrl.trim());
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : undefined;
}
