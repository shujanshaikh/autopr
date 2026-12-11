import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { appendFile, lstat, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { DOCK_FILE_BYTES, dockSandboxId } from "@autopr/shared/dock";
import type { DockFileInfo, DockOp } from "@autopr/shared/dock-protocol";
import { Effect, Option } from "effect";

import { machineTools } from "../harness/tools";
import { connectDevice } from "./dock";
import { type DockCallState, DockLink, type DockOutput, type DockRelay, DockRelayError } from "./dock-link";
import type { SandboxSession } from "./handle";

type Reply = Pick<DockCallState, "result" | "error"> & { readonly chunks?: DockOutput[] };

const missing = (error: unknown) => error instanceof Error && Reflect.get(error, "code") === "ENOENT";
const bytes = (data: Uint8Array) => new Uint8Array(data).buffer;

async function info(path: string): Promise<DockFileInfo | null> {
  try {
    const entry = await lstat(path);
    const type = entry.isDirectory() ? "directory" : entry.isSymbolicLink() ? "symlink" : "file";
    return { path, type, size: entry.size, modifiedAt: entry.mtimeMs };
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

const shell = (op: Extract<DockOp, { op: "exec" }>, input: Buffer) => new Promise<Reply>((resolve) => {
  const child = spawn("bash", ["-c", op.command], { cwd: op.cwd, env: { ...process.env, ...op.env } });
  const chunks: DockOutput[] = [];
  for (const stream of ["stdout", "stderr"] as const) {
    child[stream].on("data", (data: Buffer) => chunks.push({ seq: chunks.length, stream, data: bytes(data) }));
  }
  child.on("close", (exitCode) => resolve({ chunks, result: JSON.stringify({ exitCode, timedOut: false }) }));
  child.stdin.on("error", () => undefined);
  child.stdin.end(input);
});

async function perform(op: DockOp, input: Buffer): Promise<Reply> {
  switch (op.op) {
    case "exec":
      return await shell(op, input);
    case "spawn": {
      const child = spawn("bash", ["-c", op.command], { cwd: op.cwd, env: { ...process.env, ...op.env }, detached: true, stdio: "ignore" });
      return { result: JSON.stringify({ pid: child.pid }) };
    }
    case "kill":
      process.kill(-op.pid, "SIGKILL");
      return { result: "null" };
    case "stat":
      return { result: JSON.stringify(await Promise.all(op.paths.map(info))) };
    case "read": {
      const file = await open(op.path);
      try {
        const { size } = await file.stat();
        const { buffer, bytesRead } = await file.read(Buffer.alloc(Math.max(0, Math.min(op.length, size - op.offset))), { position: op.offset });
        return {
          ...(bytesRead > 0 ? { chunks: [{ seq: 0, data: bytes(buffer.subarray(0, bytesRead)) }] } : {}),
          result: JSON.stringify({ size }),
        };
      } finally {
        await file.close();
      }
    }
    case "write":
      await mkdir(dirname(op.path), { recursive: true });
      await (op.append ? appendFile : writeFile)(op.path, input);
      return { result: "null" };
    case "remove":
      await rm(op.path, { recursive: op.recursive });
      return { result: "null" };
    default:
      throw new Error(`${op.op} is not faked.`);
  }
}

function device() {
  const home = mkdtempSync(join(tmpdir(), "autopr-device-session-"));
  const workDir = join(home, "app");
  mkdirSync(join(workDir, "packages/core"), { recursive: true });
  const ops: string[] = [];
  const cancelled: string[] = [];
  const answers = new Map<string, DockCallState>();
  const relay: DockRelay = {
    connection: () => Effect.succeed({ name: "Build box", online: true, home }),
    send: ({ callId, op, input }) => Effect.promise(async () => {
      const request = JSON.parse(op) as DockOp;
      ops.push(request.op);
      const reply = await perform(request, Buffer.concat(input.map((chunk) => new Uint8Array(chunk)))).catch((error: Error): Reply => ({
        error: { code: missing(error) ? "file_not_found" : "failed", message: error.message },
      }));
      answers.set(callId, { status: "done", online: true, more: false, chunks: [], ...reply });
    }),
    next: ({ callId }) => Effect.sync(() => answers.get(callId) ?? null),
    cancel: ({ callId }) => Effect.sync(() => cancelled.push(callId)),
  };
  const sandboxId = dockSandboxId("device-1", "thread-1");
  const connect = (link: DockRelay = relay) => connectDevice(sandboxId).pipe(Effect.provideService(DockLink, Option.some(link)));
  const session = Effect.gen(function* () {
    const sandbox = yield* connect();
    return { sandbox, sdk: yield* sandbox.attach, workDir } satisfies SandboxSession;
  });
  return { home, workDir, ops, cancelled, relay, connect, session };
}

const useTool = (session: SandboxSession, name: string, input: unknown, patch = false) => Effect.promise(async () => {
  const tools = machineTools(session, "write", patch ? { patchTool: (apply) => ({ execute: apply }) as never } : undefined);
  const { execute } = tools[name] as unknown as { execute: (input: unknown, options: object) => Promise<{ text?: string; status?: string; output?: string }> };
  return await execute(input, {});
});

describe("what one tool call costs on a device", () => {
  it.live("checks the worktree once, then runs a command with one request, and one more in a subfolder", () => Effect.gen(function* () {
    const { session, ops } = device();
    const connected = yield* session;
    assert.include((yield* useTool(connected, "run", { command: "pwd" })).text, "/app");
    assert.deepStrictEqual(ops.splice(0), ["stat", "exec"]);
    yield* useTool(connected, "run", { command: "pwd" });
    assert.deepStrictEqual(ops.splice(0), ["exec"]);
    assert.include((yield* useTool(connected, "run", { command: "pwd", cwd: "packages/core" })).text, "/app/packages/core");
    assert.deepStrictEqual(ops, ["stat", "exec"]);
  }));

  it.live("reads a file with one check and one read", () => Effect.gen(function* () {
    const { session, ops, workDir } = device();
    writeFileSync(join(workDir, "packages/core/index.ts"), "export {};\n");
    assert.include((yield* useTool(yield* session, "read_file", { path: "packages/core/index.ts" })).text, "export {};");
    assert.deepStrictEqual(ops, ["stat", "read"]);
  }));

  it.live("patches files without starting a shell", () => Effect.gen(function* () {
    const { session, ops, cancelled, workDir } = device();
    const connected = yield* session;
    const patch = (operation: unknown) => useTool(connected, "apply_patch", operation, true);
    assert.strictEqual((yield* patch({ type: "create_file", path: "lib/deep/a.txt", diff: "+one" })).status, "completed");
    assert.deepStrictEqual(ops.splice(0), ["write"]);
    assert.strictEqual((yield* patch({ type: "update_file", path: "lib/deep/a.txt", diff: "@@\n-one\n+two" })).status, "completed");
    assert.deepStrictEqual(ops.splice(0), ["read", "write"]);
    assert.strictEqual(yield* Effect.promise(() => readFile(join(workDir, "lib/deep/a.txt"), "utf8")), "two\n");
    assert.deepStrictEqual(yield* patch({ type: "update_file", path: "missing.txt", diff: "@@\n-a\n+b" }), {
      status: "failed",
      output: "No file exists at missing.txt.",
    });
    assert.deepStrictEqual(ops, ["read"]);
    assert.deepStrictEqual(cancelled, []);
  }));
});

describe("files on a device", () => {
  it.live("reads and writes whole files around the size of one request", () => Effect.gen(function* () {
    const { session, home, ops } = device();
    const { sdk } = yield* session;
    for (const [size, requests] of [[0, 1], [DOCK_FILE_BYTES, 1], [DOCK_FILE_BYTES + 1, 2], [2 * DOCK_FILE_BYTES, 2]] as const) {
      const data = new Uint8Array(size).fill(7);
      yield* Effect.promise(() => sdk.files.write(join(home, "data.bin"), data));
      const read = yield* Effect.promise(() => sdk.files.read(join(home, "data.bin"), { as: "bytes" }));
      assert.isTrue(Buffer.from(read).equals(data));
      assert.deepStrictEqual(ops.splice(0), [...Array<string>(requests).fill("write"), ...Array<string>(requests).fill("read")]);
    }
  }));
});

describe("background processes on a device", () => {
  it.live("waits until the process answers on its port", () => Effect.gen(function* () {
    const { session } = device();
    const server = createServer((socket) => socket.end());
    const port = yield* Effect.acquireRelease(
      Effect.callback<number>((resume) => {
        server.listen(0, "127.0.0.1", () => resume(Effect.succeed((server.address() as { port: number }).port)));
      }),
      () => Effect.sync(() => server.close()),
    );
    const connected = yield* session;
    const { text } = yield* useTool(connected, "start_process", { name: "web", command: "sleep 30", port });
    yield* useTool(connected, "stop_process", { name: "web" });
    assert.include(text, "ready=true");
    assert.include(text, `url=http://localhost:${port}`);
  }), 20_000);
});

describe("connecting to a device", () => {
  it.live("asks again when Convex does not answer once", () => Effect.gen(function* () {
    const { connect, relay } = device();
    let asked = 0;
    const { name } = yield* connect({
      ...relay,
      connection: (call) => Effect.suspend(() => {
        asked += 1;
        return asked === 1 ? Effect.fail(new DockRelayError({ message: "fetch failed" })) : relay.connection(call);
      }),
    });
    assert.strictEqual(name, "Build box");
  }));
});
