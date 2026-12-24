import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { SandboxError as SdkError } from "@opencoredev/sandbox-sdk";
import { Effect } from "effect";

import type { SandboxSession, SdkSandboxHandle } from "../sandbox/handle";
import { runCommand, type CommandOptions } from "./command";
import type { LocalHost } from "./host";
import type { LocalProcesses } from "./processes";

export interface LocalMachine {
  readonly host: LocalHost;
  readonly processes: LocalProcesses;
  readonly outputDir: string;
}

const onFile = async <A>(path: string, operation: () => Promise<A>) => {
  try {
    return await operation();
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    throw missing ? new SdkError(`No file at ${path}`, { code: "file_not_found", cause: error }) : error;
  }
};

const localFiles = {
  read: (path: string, options?: { as: "bytes" }) =>
    onFile(path, async () => options ? new Uint8Array(await readFile(path)) : await readFile(path, "utf8")),
  write: async (path: string, data: string | Uint8Array) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  },
  stat: (path: string) => onFile(path, async () => {
    const entry = await stat(path);
    return { path, type: entry.isDirectory() ? "directory" as const : "file" as const, size: entry.size, modifiedAt: entry.mtimeMs };
  }),
  remove: (path: string, options?: { recursive?: boolean }) => onFile(path, () => rm(path, { recursive: options?.recursive ?? false })),
};

export function localSession(machine: LocalMachine, options: { readonly id: string; readonly workDir: string }): SandboxSession {
  const { id, workDir } = options;
  const sdk = {
    provider: "local",
    run: (command: string, run: Partial<CommandOptions> = {}) => runCommand(machine.host, command, { ...run, cwd: run.cwd ?? workDir }),
    files: localFiles,
  } as unknown as SdkSandboxHandle;
  return {
    sandbox: { id, name: undefined, labels: {}, keepAlive: Effect.void, attach: Effect.succeed(sdk) },
    sdk,
    workDir,
    local: machine,
  };
}
