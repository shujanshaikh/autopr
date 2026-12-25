import { SandboxError as SdkError } from "@opencoredev/sandbox-sdk";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { Effect } from "effect";

import {
  SandboxError,
  SandboxNotFound,
  SandboxProviderFailure,
  SandboxRateLimited,
  SandboxTimeout,
  errorMessage,
  type SandboxErrorReason,
} from "./errors";
import { bashCommand, shellQuote } from "./shell";

export function sdkReason(cause: unknown): SandboxErrorReason {
  const message = errorMessage(cause);
  if (cause instanceof SdkError) {
    if (cause.code === "not_found") return new SandboxNotFound({ message, cause });
    if (cause.code === "quota") return new SandboxRateLimited({ message, cause });
    if (cause.code === "timeout") return new SandboxTimeout({ message, cause });
  }
  return new SandboxProviderFailure({ message, cause });
}

export function sdkCall<A>(sandboxId: string | undefined, operation: (signal: AbortSignal) => PromiseLike<A>) {
  return Effect.tryPromise({
    try: async (signal) => await operation(signal),
    catch: (cause) => new SandboxError({ sandboxId, reason: sdkReason(cause) }),
  });
}

const LISTENING_SOCKETS = "/proc/net/tcp /proc/net/tcp6";
const listenersBefore = (port: number) => `/tmp/autopr-port-${port}`;

export function rememberListeners(port: number): string {
  const file = listenersBefore(port);
  return `cat ${LISTENING_SOCKETS} > ${file}.new 2>/dev/null; mv ${file}.new ${file}`;
}

const WAIT_FOR_NEW_LISTENER = String.raw`const fs = require("fs"), net = require("net");
const [port, before, ...tables] = process.argv.slice(1), end = Date.now() + 2000;
const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
const listeners = (table) => table.split("\n").map((line) => line.trim().split(/\s+/))
  .filter((entry) => entry[3] === "0A" && parseInt(entry[1].split(":")[1], 16) === Number(port)).map((entry) => entry[9]);
const accepts = (host) => new Promise((done) => {
  const socket = net.connect({ port, host });
  socket.on("connect", () => { socket.destroy(); done(true); });
  socket.on("error", () => done(false));
});
const started = async () => {
  if (!fs.existsSync(before) || !(await accepts("127.0.0.1") || await accepts("::1"))) return false;
  const old = listeners(read(before)), now = listeners(tables.map(read).join("\n"));
  return now.length === 0 || now.some((socket) => !old.includes(socket));
};
(async () => {
  while (!(await started())) {
    if (Date.now() > end) process.exit(1);
    await new Promise((done) => setTimeout(done, 100));
  }
  fs.rmSync(before, { force: true });
})();`;

export function bashProvider(base: Provider): Provider {
  const provider: Provider = { ...base, commandShell: "bash", previewMode: "placeholder" };
  const exec = base.exec.bind(base);
  provider.exec = (id, input) => exec(id, { ...input, command: bashCommand(input.command) });
  provider.previewUrl = async (id, port) => {
    const { exitCode } = await provider.exec(id, {
      command: `env -u NODE_OPTIONS node -e ${shellQuote(WAIT_FOR_NEW_LISTENER)} ${port} ${listenersBefore(port)} ${LISTENING_SOCKETS}`,
      cwd: "/",
      env: {},
      timeoutMs: 10_000,
      onChunk: () => undefined,
    });
    if (exitCode !== 0) throw new SdkError(`Nothing new accepts connections on port ${port} yet.`, { code: "port_not_ready" });
    return { url: `http://localhost:${port}` };
  };
  const startProcess = base.startProcess?.bind(base);
  if (startProcess) provider.startProcess = (id, input) => startProcess(id, { ...input, command: bashCommand(input.command) });
  return provider;
}
