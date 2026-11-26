import {
  getSandboxContext,
  type SandboxSessionOptions,
} from "./index";

function toPosixPath(path: string): string {
  return path.replace(/\\/g, "/");
}

function normalizePosixPath(input: string): string {
  const isAbsolute = input.startsWith("/");
  const stack: string[] = [];

  for (const part of input.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }

    if (part === "..") {
      if (stack.length > 0) {
        stack.pop();
      }
      continue;
    }

    stack.push(part);
  }

  const output = stack.join("/");
  return isAbsolute ? `/${output}` : output || ".";
}

function joinPosix(base: string, relativePath: string): string {
  const cleanBase = base.replace(/\/+$/, "") || "/";
  const cleanRelative = toPosixPath(relativePath);

  if (cleanRelative.startsWith("/")) {
    return normalizePosixPath(cleanRelative);
  }

  if (cleanBase === "/") {
    return normalizePosixPath(`/${cleanRelative}`);
  }

  return normalizePosixPath(`${cleanBase}/${cleanRelative}`);
}

function createCommandSessionId(ownerId?: string): string {
  const ownerSegment = ownerId ? `${ownerId}-` : "";
  return `autopr-${ownerSegment}${crypto.randomUUID()}`;
}

const COMMAND_TIMEOUT_EXIT_CODE = 124;
const BACKGROUND_COMMAND_START_TIMEOUT_SECONDS = 15;

export interface SandboxCommandResult {
  cwd: string;
  sessionId: string;
  cmdId?: string;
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

export function resolveSandboxPath(inputPath: string | undefined, sandboxWorkDir: string): string {
  const workDir = normalizePosixPath(toPosixPath(sandboxWorkDir));

  if (!inputPath || inputPath === ".") {
    return workDir;
  }

  const path = toPosixPath(inputPath);
  return path.startsWith("/") ? normalizePosixPath(path) : joinPosix(workDir, path);
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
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
    isBackground?: boolean;
    sessionOwnerId?: string;
    sandboxOptions?: SandboxSessionOptions;
  } = {},
): Promise<SandboxCommandResult> {
  const { sandbox, workDir } = await getSandboxContext(options.sandboxOptions);
  const cwd = options.cwd ?? workDir;
  const sessionId = createCommandSessionId(options.sessionOwnerId);
  const requestedTimeout = normalizeCommandTimeout(options.timeout);
  if (options.isBackground) {
    // The SDK's background handles do not expose stdin. Native sessions retain
    // interactive input and the existing per-run ownership contract.
    const process = sandbox.runtime.process;
    await process.createSession(sessionId);
    try {
      const result = await process.executeSessionCommand(sessionId, {
        command: `cd ${shellQuote(cwd)} && ${prependEnvExports(command, options.env)}`,
        runAsync: true,
        suppressInputEcho: true,
      }, BACKGROUND_COMMAND_START_TIMEOUT_SECONDS);
      return { ...result, cwd, sessionId, timedOut: false };
    } catch (error) {
      await process.deleteSession(sessionId).catch(() => undefined);
      throw error;
    }
  }

  // The SDK applies its CI/TERM defaults after `env`; shell exports keep caller overrides.
  const result = await sandbox.run(prependEnvExports(command, options.env), {
    cwd,
    timeoutMs: requestedTimeout === undefined ? undefined : requestedTimeout * 1_000,
    // File reads and diffs bound their output at the source; preserve their byte budgets.
    maxOutputBytes: 16 * 1024 * 1024,
  });
  return {
    cwd,
    sessionId,
    exitCode: result.timedOut ? COMMAND_TIMEOUT_EXIT_CODE : result.exitCode ?? undefined,
    stdout: result.stdout,
    stderr: result.stderr,
    output: result.output,
    timedOut: result.timedOut,
    timeout: requestedTimeout,
  };
}

const REMOTE_FILE_MISSING_EXIT_CODE = 43;
const DEFAULT_DOWNLOAD_TIMEOUT_SECONDS = 60;

/** Thrown when a remote download targets a path that does not exist. */
export class RemoteFileNotFoundError extends Error {
  constructor(readonly remotePath: string) {
    super(`Remote file not found: ${remotePath}`);
    this.name = "RemoteFileNotFoundError";
  }
}

export interface DownloadRemoteFileChunkOptions {
  remotePath: string;
  /** Hard cap on bytes transferred to the harness; enforced on the sandbox host. */
  maxBytes: number;
  /** 1-based first line to transfer. Requires endLine. Omit for a byte prefix. */
  startLine?: number;
  /** 1-based inclusive last line to transfer. Requires startLine. */
  endLine?: number;
  /** Bytes to skip within the selected line window before applying maxBytes. */
  skipBytes?: number;
  /** Also count the file's lines remotely (returned as totalLines). */
  countLines?: boolean;
  timeout?: number;
  sandboxOptions?: SandboxSessionOptions;
}

export interface RemoteFileChunk {
  /** At most maxBytes of file content. */
  content: Buffer;
  /** Full file size in bytes, measured remotely without transferring it. */
  totalBytes: number;
  /** Newline count from `wc -l` when countLines was requested. */
  totalLines?: number;
  /** True when content hit maxBytes and more of the requested range may remain. */
  reachedMaxBytes: boolean;
}

function parseChunkMetaLine(line: string): number[] {
  const numbers = line
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => Number.parseInt(part, 10));

  if (numbers.length === 0 || numbers.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error(`Could not parse sandbox download metadata: ${line}`);
  }

  return numbers;
}

/**
 * Downloads a byte-capped chunk of a remote file without ever buffering the
 * whole file in harness memory. Stats and the (base64-wrapped) payload are
 * produced by a single sandbox command so `head -c` caps the bytes on the
 * host before anything is transferred.
 */
export async function downloadRemoteFileChunk(
  options: DownloadRemoteFileChunkOptions,
): Promise<RemoteFileChunk> {
  if (!Number.isFinite(options.maxBytes) || options.maxBytes < 1) {
    throw new Error(`Invalid download byte cap: ${options.maxBytes}`);
  }

  if ((options.startLine === undefined) !== (options.endLine === undefined)) {
    throw new Error("startLine and endLine must be provided together.");
  }
  if (options.skipBytes !== undefined && (!Number.isFinite(options.skipBytes) || options.skipBytes < 0)) {
    throw new Error(`Invalid download byte offset: ${options.skipBytes}`);
  }

  if (options.remotePath.includes("\n") || options.remotePath.includes("\r")) {
    throw new Error(`Invalid remote path: ${options.remotePath}`);
  }

  const maxBytes = Math.floor(options.maxBytes);
  const quotedPath = shellQuote(options.remotePath);
  const guard =
    `if [ ! -e ${quotedPath} ]; then ` +
    `printf '%s\\n' ${shellQuote(`remote file not found: ${options.remotePath}`)} >&2; ` +
    `exit ${REMOTE_FILE_MISSING_EXIT_CODE}; fi`;
  const stats = options.countLines ? `wc -l -c < ${quotedPath}` : `wc -c < ${quotedPath}`;
  const selected = options.startLine !== undefined
    ? `sed -n ${shellQuote(`${options.startLine},${options.endLine}p`)} -- ${quotedPath}`
    : undefined;
  const skipped = options.skipBytes
    ? `${selected ?? `cat -- ${quotedPath}`} | tail -c +${Math.floor(options.skipBytes) + 1}`
    : selected;
  const payload = skipped
    ? `${skipped} | head -c ${maxBytes} | base64 | tr -d '\\n'`
    : `head -c ${maxBytes} -- ${quotedPath} | base64 | tr -d '\\n'`;
  const command = `${guard}; ${stats}; ${payload}`;

  const result = await executeSandboxCommand(command, {
    cwd: "/",
    timeout: options.timeout ?? DEFAULT_DOWNLOAD_TIMEOUT_SECONDS,
    sandboxOptions: options.sandboxOptions,
  });

  if (result.exitCode === REMOTE_FILE_MISSING_EXIT_CODE) {
    throw new RemoteFileNotFoundError(options.remotePath);
  }

  if (result.timedOut || result.exitCode !== 0) {
    throw new Error(
      `Could not download ${options.remotePath}: ${result.stderr ?? result.output ?? "unknown error"}`,
    );
  }

  const output = result.stdout ?? result.output ?? "";
  const separatorIndex = output.indexOf("\n");
  const metaLine = separatorIndex === -1 ? output : output.slice(0, separatorIndex);
  const base64Payload = separatorIndex === -1 ? "" : output.slice(separatorIndex + 1);
  const numbers = parseChunkMetaLine(metaLine);
  const expectedMetaCount = options.countLines ? 2 : 1;

  if (numbers.length !== expectedMetaCount) {
    throw new Error(`Could not parse sandbox download metadata: ${metaLine}`);
  }

  const content = base64Payload ? Buffer.from(base64Payload, "base64") : Buffer.alloc(0);

  return {
    content,
    totalBytes: options.countLines ? numbers[1]! : numbers[0]!,
    totalLines: options.countLines ? numbers[0] : undefined,
    reachedMaxBytes: content.length >= maxBytes,
  };
}
