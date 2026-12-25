import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { connectSandbox, SandboxError } from "@opencoredev/sandbox-sdk";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { Effect } from "effect";

import type { SandboxSession, SdkSandboxHandle } from "../sandbox/handle";

export function hostProvider(): Provider {
  const info = { id: "host-1", labels: {}, state: "running" as const, createdAt: 0 };
  const notFound = (path: string) => (error: NodeJS.ErrnoException) => {
    throw error.code === "ENOENT" ? new SandboxError(`No file at ${path}`, { code: "file_not_found" }) : error;
  };
  const fileInfo = async (path: string) => {
    const entry = await stat(path).catch(notFound(path));
    return { path, type: entry.isDirectory() ? "directory" as const : "file" as const, size: entry.size, modifiedAt: entry.mtimeMs };
  };
  return {
    name: "host",
    keyMode: "exact",
    commandShell: "bash",
    capabilities: new Set(),
    create: async () => info,
    find: async () => info,
    connect: async () => info,
    list: async () => [info],
    destroy: async () => undefined,
    exec: (_id, input) => new Promise((resolve) => {
      const child = spawn("bash", ["-c", input.command], {
        cwd: input.cwd,
        env: { ...process.env, ...input.env },
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdin.end(input.stdin ?? "");
      let timedOut = false;
      const kill = () => {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, input.timeoutMs);
      input.signal?.addEventListener("abort", kill, { once: true });
      child.stdout.on("data", (data: Buffer) => input.onChunk({ stream: "stdout", text: data.toString() }));
      child.stderr.on("data", (data: Buffer) => input.onChunk({ stream: "stderr", text: data.toString() }));
      child.on("close", (exitCode) => {
        clearTimeout(timer);
        resolve({ exitCode, timedOut });
      });
    }),
    files: {
      read: async (_id, path) => new Uint8Array(await readFile(path).catch(notFound(path))),
      write: async (_id, path, data) => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, data);
      },
      list: async (_id, path) => Promise.all((await readdir(path)).map((name) => fileInfo(join(path, name)))),
      stat: async (_id, path) => fileInfo(path),
      remove: async (_id, path, options) => rm(path, { recursive: options.recursive }).catch(notFound(path)),
      mkdir: async (_id, path) => void await mkdir(path, { recursive: true }),
    },
    previewUrl: async () => ({ url: "http://127.0.0.1" }),
    native: () => ({}),
  };
}

export async function hostSession(workDir: string, provider: Provider = hostProvider()): Promise<SandboxSession> {
  const sdk = await connectSandbox(provider, "host-1", { recoverSecrets: false }) as unknown as SdkSandboxHandle;
  return { sandbox: { id: "host-1", name: undefined, labels: {}, keepAlive: Effect.void, attach: Effect.succeed(sdk) }, sdk, workDir };
}
